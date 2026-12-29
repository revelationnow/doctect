import React, { useEffect, useState } from 'react';
import { api, type Send } from '../api';
import { messageOf, Problem } from '../ui';

const REASONS: Record<string, string> = {
  offline: 'reMarkable could not be reached.',
  unpaired: 'reMarkable no longer accepts this server.',
  'folder-gone': 'That folder is no longer on the tablet. Send the planner again and choose another.',
  interrupted: 'The server stopped before the upload finished.',
  rejected: 'reMarkable did not accept the upload. Its cloud may have changed.',
};

const UNSURE: Record<string, string> = {
  offline: 'The connection to reMarkable was lost.',
  interrupted: REASONS.interrupted,
};

/** One send, followed until it settles. */
export function SendState({ initial }: { initial: Send }) {
  const [send, setSend] = useState(initial), [problem, setProblem] = useState('');
  useEffect(() => { setSend(initial); }, [initial]);
  useEffect(() => {
    if (send.status !== 'sending') return undefined;
    let left = false, timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      try {
        const next = await api.send(send.id);
        if (left) return;
        setProblem('');
        if (next.status !== 'sending') { setSend(next); return; }
      } catch (error) { if (!left) setProblem(messageOf(error)); }
      if (!left) timer = setTimeout(look, 1500);
    };
    timer = setTimeout(look, 500);
    return () => { left = true; clearTimeout(timer); };
  }, [send.id, send.status]);

  const attempt = async (work: () => Promise<unknown>, next: Send['status']) => {
    setProblem('');
    try { await work(); setSend({ ...send, status: next, error: null }); } catch (error) { setProblem(messageOf(error)); }
  };
  const retry = (force: boolean) => { void attempt(() => api.retry(send.id, force), 'sending'); };
  const download = <a className="button" href={`/api/sends/${encodeURIComponent(send.id)}/pdf`} download>Download PDF</a>;
  const dismiss = <button className="link" onClick={() => { void attempt(() => api.cancel(send.id), 'cancelled'); }}>Dismiss</button>;
  return (
    <>
      <p role="status" className={`state ${send.status}`}>
        {send.status === 'sending' && 'Sending to reMarkable. You can close this tab.'}
        {send.status === 'sent' && 'Sent. It appears on your tablet after its next sync.'}
        {send.status === 'making' && 'Being made in another tab, or left unfinished.'}
        {send.status === 'cancelled' && 'Cancelled.'}
        {send.status === 'failed' && `Not sent. ${REASONS[send.error ?? ''] ?? REASONS.rejected}`}
        {send.status === 'unsure' && `${UNSURE[send.error ?? ''] ?? 'reMarkable did not answer as expected.'} This may already be on your tablet. Try again looks for it first; Send anyway does not.`}
      </p>
      {problem && <Problem>{problem}</Problem>}
      {send.status === 'failed' && <div className="buttons">
        {send.error === 'unpaired' ? <a className="button" href="#/tablet">Pair again</a> : null}
        {send.error !== 'folder-gone' && <button onClick={() => retry(false)}>Try again</button>}
        {download}{dismiss}
      </div>}
      {send.status === 'making' && <div className="buttons">{dismiss}</div>}
      {send.status === 'unsure' && <div className="buttons">
        <button onClick={() => retry(false)}>Try again</button><button onClick={() => retry(true)}>Send anyway</button>{download}{dismiss}
      </div>}
    </>
  );
}

export function Sent() {
  const [sends, setSends] = useState<Send[]>(), [problem, setProblem] = useState('');
  useEffect(() => { api.sends().then(setSends, error => setProblem(messageOf(error))); }, []);
  const shown = sends?.filter(send => send.status !== 'cancelled');
  return (
    <section>
      <h1>Sent</h1>
      {problem && <Problem>{problem}</Problem>}
      {shown?.length === 0 && <p className="quiet">Nothing yet. <a href="#/">Find a planner in the gallery</a>.</p>}
      {shown && shown.length > 0 && (
        <ul className="sends">
          {shown.map(send => (
            <li key={send.id}>
              <h2><a href={`#/planner/${encodeURIComponent(send.galleryId)}`}>{send.name}</a></h2>
              <p className="quiet">{send.variantName}{send.pageCount ? ` · ${send.pageCount.toLocaleString('en')} pages` : ''} · {new Date(send.sentAt ?? send.createdAt).toLocaleString()}</p>
              <SendState initial={send} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
