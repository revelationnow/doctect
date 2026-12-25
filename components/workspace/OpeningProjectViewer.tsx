import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, LoaderCircle, PanelsTopLeft } from 'lucide-react';
import type { AppNode, AppState, TemplateElement } from '../../types';
import { useEditorFormFactor } from '../../hooks/useEditorFormFactor';
import { trackEvent } from '../../services/analytics';
import { fitTemplateScale } from '../../services/generatorVisualPreview';
import { computePageOrder, resolveLinkTargetId, resolveReferenceNode } from '../../services/pageLinks';
import { describeTimeLeft, openingProgress } from '../../services/openingEstimate';
import { yieldBetweenPages } from '../../services/exportYield';
import { loadProjectState } from '../../services/loadProjectState';
import { sortElementsForRender } from '../../services/layers';
import { FormFactorProvider } from '../editor-layout/FormFactorContext';
import { ViewOnlyProjectEditor } from '../ProjectEditor';
import { ReadOnlyPagePreview } from '../canvas/ReadOnlyPagePreview';
import { getElementBounds, gridLeadingOffset, traverseGridData } from '../canvas/elementBounds';

/** What the viewer shows: enough of a downloaded project to draw it. */
export type ViewableProject = Pick<AppState, 'nodes' | 'rootId' | 'variants' | 'activeVariantId' | 'selectedNodeId'>;
export interface OpeningView { nodeId: string; variantId: string; templateId?: string }

/** A wait longer than this, expected or actual, offers the editor itself, view only. */
const EDITOR_OFFER_MS = 5000;
/** Keys the view-only editor needs for its buttons and sheets. None of them edits in the editor waiting underneath. */
const EDITOR_KEYS = new Set(['Tab', 'Enter', ' ', 'Escape']);

interface OpeningProjectViewerProps {
  projectId: string;
  name: string;
  project: ViewableProject;
  /** `performance.now()` when storing the project began, and how long that is expected to take. */
  startedAt: number;
  estimateMs: number;
  /** The page and variant now shown, reported only once the user has changed one. */
  onViewChange(view: OpeningView): void;
}

/** Gallery View First: the project, view only, while the browser stores it. Nothing here can edit, so leaving or a
 * failed save never costs work. Pages, their order and their links follow the PDF export. */
export function OpeningProjectViewer({ projectId, name, project, startedAt, estimateMs, onViewChange }: OpeningProjectViewerProps) {
  const pages = useMemo(() => computePageOrder(project), [project]);
  const pageIndex = useMemo(() => new Map(pages.map((id, index) => [id, index])), [pages]);
  const pageFor = useCallback((id: string | undefined): string | undefined => {
    const node = id !== undefined && Object.hasOwn(project.nodes, id) ? resolveReferenceNode(project.nodes[id], project.nodes) : undefined;
    return node && pageIndex.has(node.id) ? node.id : undefined;
  }, [project, pageIndex]);
  const [view, setView] = useState<OpeningView>(() => ({ nodeId: pageFor(project.selectedNodeId) ?? pages[0], variantId: project.activeVariantId }));
  const show = useCallback((patch: Partial<OpeningView>) => {
    const next = { ...view, ...patch };
    setView(next); onViewChange(next);
  }, [view, onViewChange]);

  const [editorState, setEditorState] = useState<AppState>();
  const waitIsLong = useWaitIsLong(startedAt, estimateMs), editorArea = useRef<HTMLDivElement>(null);
  const openEditor = () => {
    // The loader fills in what an older or partial project lacks, on its own copy.
    const state = loadProjectState(project).state;
    setEditorState({ ...state, viewMode: 'hierarchy', activeVariantId: view.variantId, selectedNodeId: view.nodeId, selectedNodeIds: [view.nodeId] });
  };
  const inEditor = editorState !== undefined;
  useEffect(() => { if (inEditor) editorArea.current?.focus({ preventScroll: true }); }, [inEditor]);

  const node = project.nodes[view.nodeId], index = pageIndex.get(view.nodeId) ?? 0;
  const variants = Object.values(project.variants);
  const template = project.variants[view.variantId]?.templates[node.type];
  const { elements, links } = useMemo(() => {
    if (!template) return { elements: [], links: [] };
    // As the PDF: no link that leads nowhere, and no placeholder cells for a grid without items.
    const drawn = template.elements.filter(element => (!hasInternalLink(element)
      || pageFor(resolveLinkTargetId(element, node, project.nodes)) !== undefined) && gridItems(element, node, project.nodes)?.length !== 0);
    return { elements: drawn, links: sortElementsForRender(drawn, template.layers).flatMap(element => pageLinks(element, node, project.nodes, pageFor)) };
  }, [template, node, project, pageFor]);

  const area = useRef<HTMLDivElement>(null), size = useElementSize(area);
  const scale = template ? fitTemplateScale(template, size.width - 32, size.height - 32) : 1;

  const previous = pages[index - 1], next = pages[index + 1];
  const keys = useRef<(event: KeyboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    keys.current = event => {
      if (event.target instanceof HTMLSelectElement || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.key === 'ArrowRight' ? next : event.key === 'ArrowLeft' ? previous : event.key === 'Home' ? pages[0] : undefined;
      if (target !== undefined) { event.preventDefault(); show({ nodeId: target }); }
    };
  });
  useEffect(() => {
    // The editor mounts underneath before this lifts, and its shortcuts listen on the window. Taking every key in the
    // capture phase keeps a stray Delete from reaching it. Buttons still work: activation is a default action.
    const listener = (event: KeyboardEvent) => {
      if (inEditor && EDITOR_KEYS.has(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) return;
      event.stopImmediatePropagation();
      if (!inEditor) keys.current(event);
    };
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [inEditor]);

  if (editorState) return (
    // Below the editor's own sheets and dialogs, which open at the end of the page at z-50.
    <main className="fixed inset-0 z-40 flex flex-col bg-white text-slate-900" aria-labelledby="opening-viewer-heading">
      <header className="border-b border-slate-200 px-4 pb-2 pt-3">
        <h1 id="opening-viewer-heading" className="truncate text-sm font-semibold">Opening “{name}”</h1>
        <SavingProgress startedAt={startedAt} estimateMs={estimateMs} message="View only until this is saved. Then you can edit." />
      </header>
      <div ref={editorArea} tabIndex={-1} role="region" aria-label="Editor, view only" className="min-h-0 flex-1 outline-none">
        <ViewOnlyEditor projectId={projectId} name={name} initialState={editorState} onViewChange={onViewChange} />
      </div>
    </main>
  );
  return (
    <main className="fixed inset-0 z-[200] flex flex-col bg-slate-200 text-slate-900" aria-labelledby="opening-viewer-heading">
      <header className="bg-white px-4 pb-2 pt-3">
        <h1 id="opening-viewer-heading" className="truncate text-sm font-semibold">Opening “{name}”</h1>
        <SavingProgress startedAt={startedAt} estimateMs={estimateMs} />
      </header>
      <nav aria-label="Pages" className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 border-b border-slate-200 bg-white px-4 pb-2 text-sm">
        <div className="flex min-w-0 items-center gap-1">
          <PageButton label="Previous page" target={previous} onShow={nodeId => show({ nodeId })}><ChevronLeft size={18} aria-hidden="true" /></PageButton>
          <span className="min-w-0 max-w-64 truncate text-center tabular-nums text-slate-700">
            {node.title} <span className="text-slate-500">({index + 1} of {pages.length})</span>
          </span>
          <PageButton label="Next page" target={next} onShow={nodeId => show({ nodeId })}><ChevronRight size={18} aria-hidden="true" /></PageButton>
        </div>
        {variants.length > 1 && (
          <label className="flex min-w-0 items-center gap-2 text-slate-600">
            Variant
            <select value={view.variantId} onChange={event => show({ variantId: event.target.value })}
              className="min-h-9 min-w-0 max-w-64 rounded-md border border-slate-300 bg-white px-2 text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500">
              {variants.map(variant => <option key={variant.id} value={variant.id}>{variant.name}</option>)}
            </select>
          </label>
        )}
        <DownloadPdf name={name} project={project} variantId={view.variantId} />
        {waitIsLong && (
          <button type="button" onClick={openEditor} title="Look around the editor while the project is saved. Editing unlocks when that is done."
            className="inline-flex min-h-9 items-center gap-2 rounded-md border border-slate-300 bg-white px-3 font-medium text-slate-800 hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2">
            <PanelsTopLeft size={16} aria-hidden="true" /> Go to the editor
          </button>
        )}
      </nav>
      <div ref={area} className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
        {template ? (
          <ReadOnlyPagePreview key={`${view.variantId}:${view.nodeId}`} testId="opening-viewer-page" template={template} elements={elements}
            nodes={project.nodes} currentNodeId={view.nodeId} scale={scale} className="shrink-0 shadow-lg [&_[data-element-id]]:outline-none">
            {links.map(link => <PageLinkArea key={link.key} link={link} nodes={project.nodes} onShow={nodeId => show({ nodeId })} />)}
          </ReadOnlyPagePreview>
        ) : <p className="px-4 text-center text-sm text-slate-600">This variant has no design for this page.</p>}
      </div>
    </main>
  );
}

/** The editor in the layout this window gets, as EditorPage sets it up. */
function ViewOnlyEditor(props: React.ComponentProps<typeof ViewOnlyProjectEditor>) {
  const { layout, input } = useEditorFormFactor();
  return <FormFactorProvider value={layout} input={input}><ViewOnlyProjectEditor {...props} /></FormFactorProvider>;
}

function useWaitIsLong(startedAt: number, estimateMs: number): boolean {
  const [long, setLong] = useState(estimateMs > EDITOR_OFFER_MS);
  useEffect(() => {
    if (long) return undefined;
    const timer = setTimeout(() => setLong(true), Math.max(0, startedAt + EDITOR_OFFER_MS - performance.now()));
    return () => clearTimeout(timer);
  }, [long, startedAt]);
  return long;
}

function PageButton({ label, target, onShow, children }: { label: string; target: string | undefined; onShow(id: string): void; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={target === undefined} onClick={() => { if (target !== undefined) onShow(target); }}
      className="inline-flex size-9 shrink-0 items-center justify-center rounded-md text-slate-700 hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-30">
      {children}
    </button>
  );
}

/** Exports the shown variant while the save goes on. It yields between pages so the viewer stays usable, and carries on
 * to the download if the editor takes over first. */
function DownloadPdf({ name, project, variantId }: { name: string; project: ViewableProject; variantId: string }) {
  const [percent, setPercent] = useState<number>(), [failed, setFailed] = useState(false);
  const busy = percent !== undefined;
  const download = async () => {
    setPercent(0); setFailed(false);
    try {
      // Loaded on demand: most people only look.
      const { generatePDF } = await import('../../services/pdfService');
      await generatePDF(project as AppState, { variantId, projectName: name, onPage: yieldBetweenPages(setPercent) });
      trackEvent('pdf_exported', { source: 'opening-viewer' });
    } catch (error) {
      console.error('Could not export the PDF while the project is being saved:', error);
      setFailed(true);
    } finally { setPercent(undefined); }
  };
  return <>
    <button type="button" onClick={() => { void download(); }} disabled={busy}
      className="inline-flex min-h-9 items-center gap-2 rounded-md bg-blue-600 px-3 font-medium tabular-nums text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:cursor-wait disabled:bg-blue-800">
      {busy ? <LoaderCircle size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Download size={16} aria-hidden="true" />}
      {busy ? `Making PDF, ${percent}%` : 'Download PDF'}
    </button>
    {failed && <p role="alert" className="text-red-700">The PDF could not be made. Try again.</p>}
  </>;
}

function SavingProgress({ startedAt, estimateMs, message = 'Saving to this browser. You can edit in a moment.' }: { startedAt: number; estimateMs: number; message?: string }) {
  const elapsedNow = () => performance.now() - startedAt;
  const [elapsed, setElapsed] = useState(elapsedNow), bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const timer = setInterval(() => setElapsed(elapsedNow()), 500);
    return () => clearInterval(timer);
  }, [startedAt]);
  useEffect(() => {
    // Mounting the editor blocks the page for a moment. A transform animation keeps the bar moving through it.
    if (!bar.current?.animate) return undefined;
    const steps = [0, 1, 1.5, 2, 3, 5, 10];
    const animation = bar.current.animate(steps.map(step => ({ offset: step / 10, transform: `scaleX(${openingProgress(step * estimateMs, estimateMs)})` })),
      { duration: 10 * estimateMs, fill: 'forwards' });
    animation.currentTime = elapsedNow();
    return () => animation.cancel();
  }, [startedAt, estimateMs]);
  const progress = openingProgress(elapsed, estimateMs), timeLeft = describeTimeLeft(elapsed, estimateMs);
  return <>
    <div className="mt-0.5 flex flex-wrap justify-between gap-x-4 text-sm text-slate-600">
      <p role="status">{message}</p>
      <p aria-hidden="true" className="text-slate-800">{timeLeft}</p>
    </div>
    <div role="progressbar" aria-label="Saving the project" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}
      aria-valuetext={timeLeft} className="mt-2 h-1 overflow-hidden rounded-full bg-slate-200">
      <div ref={bar} className="h-full origin-left bg-blue-600" style={{ transform: `scaleX(${progress})` }} />
    </div>
  </>;
}

interface PageLink { key: string; x: number; y: number; w: number; h: number; rotation: number; origin: string; nodeId?: string; url?: string; label?: string }

const hasInternalLink = (element: TemplateElement): boolean => Boolean(element.linkTarget) && element.linkTarget !== 'none' && element.linkTarget !== 'url';

const safeUrl = (value: string | undefined): string | undefined => {
  try { return value && ['http:', 'https:', 'mailto:'].includes(new URL(value).protocol) ? value : undefined; } catch { return undefined; }
};

/** The nodes a grid shows on this page, or undefined for any other element. */
function gridItems(element: TemplateElement, node: AppNode, nodes: Record<string, AppNode>): string[] | undefined {
  if (element.type !== 'grid' || !element.gridConfig) return undefined;
  const { sourceType, sourceId, traversalPath, dataSliceStart = 0, dataSliceCount } = element.gridConfig;
  const root = sourceType === 'current' ? node.id : sourceId;
  if (!root || !nodes[root]) return [];
  const all = traversalPath?.length ? traverseGridData([root], traversalPath, 0, nodes) : nodes[root].children ?? [];
  return all.slice(dataSliceStart, dataSliceCount === undefined ? undefined : dataSliceStart + dataSliceCount);
}

/** The clickable areas of one element: its own link, or one per linked grid cell. */
function pageLinks(element: TemplateElement, node: AppNode, nodes: Record<string, AppNode>, pageFor: (id: string | undefined) => string | undefined): PageLink[] {
  const origin = element.transformOrigin ?? { x: 0.5, y: 0.5 };
  const area = (key: string, x: number, y: number, w: number, h: number): PageLink =>
    ({ key, x, y, w, h, rotation: element.rotation || 0, origin: `${origin.x * 100}% ${origin.y * 100}%` });
  if (element.type === 'grid' && element.gridConfig) {
    if (element.rotation) return []; // The PDF does not link the cells of a rotated grid either.
    const { cols, gapX = 10, gapY = 10 } = element.gridConfig, items = gridItems(element, node, nodes) ?? [];
    const columns = Math.max(1, cols || 3), offset = gridLeadingOffset(element.gridConfig, items, nodes, columns);
    return items.flatMap((id, position) => {
      const nodeId = pageFor(id), cell = position + offset;
      return nodeId === undefined ? [] : [{ ...area(`${element.id}:${position}`, element.x + (cell % columns) * (element.w + gapX),
        element.y + Math.floor(cell / columns) * (element.h + gapY), element.w, element.h), nodeId }];
    });
  }
  const bounds = getElementBounds(element, nodes, node.id), link = area(element.id, element.x, element.y, bounds.w, bounds.h);
  if (element.linkTarget === 'url') {
    const url = safeUrl(element.linkValue);
    return url ? [{ ...link, url }] : [];
  }
  return hasInternalLink(element) ? [{ ...link, nodeId: pageFor(resolveLinkTargetId(element, node, nodes)) }] : [];
}

function PageLinkArea({ link, nodes, onShow }: { link: PageLink; nodes: Record<string, AppNode>; onShow(id: string): void }) {
  const className = 'absolute cursor-pointer rounded-sm hover:outline hover:outline-1 hover:outline-blue-500/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500';
  const style: React.CSSProperties = { left: link.x, top: link.y, width: link.w, height: link.h, pointerEvents: 'auto',
    transform: link.rotation ? `rotate(${link.rotation}deg)` : undefined, transformOrigin: link.origin };
  if (link.url) return <a href={link.url} target="_blank" rel="noopener noreferrer" aria-label={link.url} className={className} style={style} />;
  const target = link.nodeId!;
  // Pointer-sized targets over a drawn page; keyboard users have the page buttons, not hundreds of tab stops.
  return <button type="button" tabIndex={-1} aria-label={`Go to ${nodes[target].title}`} className={className} style={style} onClick={() => onShow(target)} />;
}

function useElementSize(ref: React.RefObject<HTMLElement | null>): { width: number; height: number } {
  const [size, setSize] = useState(() => ({ width: window.innerWidth, height: Math.max(200, window.innerHeight - 120) }));
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setSize({ width, height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}

/** A downloaded project the viewer cannot draw falls back to the opening checklist; the save goes on regardless. */
export class OpeningViewerBoundary extends React.Component<{ fallback: React.ReactNode; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { console.warn('Could not preview the project while it is being saved:', error); }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}
