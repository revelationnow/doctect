import React, { useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import type { AppState } from '../../../types';
import { loadProjectState } from '../../../services/loadProjectState';
import { api, ApiError, type GalleryDetail, type Send } from '../api';
import { makePdf } from '../makePdf';
import { Field, messageOf, Problem } from '../ui';
import { orderVariants } from '../variants';
import { SendState } from './Sent';

type Step =
  | { at: 'choose'; problem?: string }
  | { at: 'again'; before: Send }
  | { at: 'making'; done: number; total: number }
  | { at: 'fonts'; families: string[]; upload(): Promise<void> }
  | { at: 'uploading' }
  | { at: 'handed-over'; send: Send };

export function Planner({ galleryId, model, onUnpaired }: { galleryId: string; model: string | null; onUnpaired(): Promise<void> }) {
  const [detail, setDetail] = useState<GalleryDetail>(), [project, setProject] = useState<{ commitId: string; state: AppState }>();
  const [folders, setFolders] = useState<{ id: string; path: string }[]>(), [problem, setProblem] = useState(''), [folderProblem, setFolderProblem] = useState('');
  const [variantId, setVariantId] = useState(''), [folderId, setFolderId] = useState(''), [step, setStep] = useState<Step>({ at: 'choose' });
  const running = useRef<{ stop: AbortController; sendId?: string }>(undefined);

  useEffect(() => {
    let left = false;
    const show = <T,>(work: Promise<T>, use: (value: T) => void, fail: (message: string) => void) =>
      work.then(value => { if (!left) use(value); }, error => { if (!left) fail(messageOf(error)); });
    void show(api.planner(galleryId), setDetail, setProblem);
    void show(api.project(galleryId).then(({ commitId, state }) => ({ commitId, state: loadProjectState(state).state })), setProject, setProblem);
    void show(api.folders(), setFolders, setFolderProblem);
    return () => { left = true; };
  }, [galleryId]);

  const variants = useMemo(() => (project ? orderVariants(project.state, model) : []), [project, model]);
  const chosen = variantId || variants[0]?.id || '';

  // Until the server has the PDF, leaving loses the work, so the browser asks, and going elsewhere in the page cancels it.
  const busy = step.at === 'making' || step.at === 'fonts' || step.at === 'uploading';
  useEffect(() => {
    if (!busy) return undefined;
    const ask = (event: BeforeUnloadEvent) => { event.preventDefault(); };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [busy]);
  const abandon = async () => {
    const { stop, sendId } = running.current ?? {};
    running.current = undefined;
    stop?.abort();
    if (sendId) await api.cancel(sendId).catch(() => {}); // The server also cancels it at its next start.
  };
  useEffect(() => () => { void abandon(); }, []);

  const give = async (run: { stop: AbortController; sendId?: string }, sendId: string, bytes: ArrayBuffer, pageCount: number) => {
    setStep({ at: 'uploading' });
    const send = await api.givePdf(sendId, bytes, pageCount);
    if (running.current === run) running.current = undefined; // The server has it now: nothing here can lose it.
    if (!run.stop.signal.aborted) setStep({ at: 'handed-over', send });
  };
  const start = async (allowDuplicate: boolean) => {
    if (!project) return;
    const run: { stop: AbortController; sendId?: string } = { stop: new AbortController() }, { signal } = run.stop;
    running.current = run;
    const failed = async (message: string) => {
      if (signal.aborted) return;
      await abandon();
      setStep({ at: 'choose', problem: message });
    };
    setStep({ at: 'making', done: 0, total: 0 });
    let started: { send: Send; maxPdfBytes: number };
    try {
      started = await api.start({ galleryId, commitId: project.commitId, variantId: chosen, folderId: folderId || null, allowDuplicate });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.code === 'already-sent' && error.sends?.[0]) {
        running.current = undefined;
        setStep({ at: 'again', before: error.sends[0] });
      } else if (error instanceof ApiError && error.code === 'unpaired') await onUnpaired();
      else await failed(messageOf(error));
      return;
    }
    run.sendId = started.send.id;
    if (signal.aborted) { await api.cancel(run.sendId).catch(() => {}); return; }

    const families = new Set<string>();
    let pdf: { bytes: ArrayBuffer; pageCount: number };
    try {
      pdf = await makePdf(project.state, chosen, { signal, onFontError: family => families.add(family), onProgress: (done, total) => setStep({ at: 'making', done, total }) });
    } catch (error) {
      console.error('The PDF could not be made:', error);
      await failed('The PDF could not be made. Try again, or choose another version.');
      return;
    }
    if (signal.aborted) return;
    if (pdf.bytes.byteLength > started.maxPdfBytes) {
      await failed(`This PDF is ${Math.ceil(pdf.bytes.byteLength / 1e6)} MB, larger than this server accepts. The MAX_PDF_MB setting changes that.`);
      return;
    }
    const upload = () => give(run, started.send.id, pdf.bytes, pdf.pageCount).catch(error => failed(messageOf(error)));
    if (families.size > 0) setStep({ at: 'fonts', families: [...families], upload });
    else await upload();
  };

  if (problem) return <section><p><a href="#/">Back to the gallery</a></p><Problem>{problem}</Problem></section>;
  const percent = step.at === 'making' && step.total > 0 ? Math.round((step.done / step.total) * 100) : 0;
  return (
    <section>
      <p><a href="#/">Back to the gallery</a></p>
      <h1>{detail?.name ?? 'Opening the planner…'}</h1>
      {detail && <p className="quiet">by {detail.author}</p>}
      {detail && detail.previews.length > 0 && (
        <div className="previews" tabIndex={0} role="group" aria-label="Preview pages">
          {detail.previews.map((preview, index) => <img key={preview.id} src={`/api/thumbnails/${encodeURIComponent(preview.id)}`} alt={`Preview ${index + 1}`} />)}
        </div>
      )}

      <div className="panel">
        {step.at === 'choose' && <>
          <Field label="Version">
            <select value={chosen} onChange={event => setVariantId(event.target.value)} disabled={!project}>
              {project ? variants.map(variant => <option key={variant.id} value={variant.id}>{variant.name}</option>) : <option value="">Loading versions…</option>}
            </select>
          </Field>
          <Field label="Folder" hint={folderProblem || undefined}>
            <select value={folderId} onChange={event => setFolderId(event.target.value)}>
              <option value="">My files</option>
              {folders?.map(folder => <option key={folder.id} value={folder.id}>{folder.path}</option>)}
            </select>
          </Field>
          {step.problem && <Problem>{step.problem}</Problem>}
          <button className="primary" disabled={!project} onClick={() => { void start(false); }}>Send to tablet</button>
        </>}

        {step.at === 'again' && <>
          <h2>Send another copy?</h2>
          <p>You sent {step.before.variantName} on {new Date(step.before.sentAt ?? step.before.createdAt).toLocaleDateString()}. The copy already on your tablet is not replaced, so anything written in it stays.</p>
          <div className="buttons">
            <button className="primary" onClick={() => { void start(true); }}>Send another copy</button>
            <button onClick={() => setStep({ at: 'choose' })}>Not now</button>
          </div>
        </>}

        {step.at === 'making' && <>
          <h2>Making the PDF</h2>
          <div className="bar" role="progressbar" aria-label="Making the PDF" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><span style={{ width: `${percent}%` }} /></div>
          <p className="quiet">{step.total > 0 ? `${step.done.toLocaleString('en')} of ${step.total.toLocaleString('en')} pages` : 'Getting ready'}</p>
          <p>Keep this tab open until the PDF is made.</p>
          <button onClick={() => { void abandon(); setStep({ at: 'choose' }); }}>Cancel</button>
        </>}

        {step.at === 'fonts' && <>
          <h2>Some fonts could not be loaded</h2>
          <p>Text in {step.families.join(', ')} will look different from the preview. This is often a passing network problem, so trying again later may fix it.</p>
          <div className="buttons">
            <button className="primary" onClick={() => { void step.upload(); }}>Send anyway</button>
            <button onClick={() => { void abandon(); setStep({ at: 'choose' }); }}>Cancel</button>
          </div>
        </>}

        {step.at === 'uploading' && <><h2>Handing the PDF to your server</h2><p>Keep this tab open for a moment longer.</p></>}

        {step.at === 'handed-over' && <>
          <SendState initial={step.send} />
          <button onClick={() => setStep({ at: 'choose' })}>Send another version</button>
        </>}
      </div>

      {detail?.description && (
        <div className="description">
          <Markdown disallowedElements={['img']} components={{
            h1: 'h2', // The page has its own title.
            a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
          }}>{detail.description}</Markdown>
        </div>
      )}
    </section>
  );
}
