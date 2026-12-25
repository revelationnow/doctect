import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { ChevronLeft, ChevronRight, Download, Eye, LoaderCircle, Pencil } from 'lucide-react';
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
import { WaitingPhrase } from './WaitingPhrase';
import { getElementBounds, gridLeadingOffset, traverseGridData } from '../canvas/elementBounds';

/** What the viewer shows: enough of a downloaded project to draw it. */
export type ViewableProject = Pick<AppState, 'nodes' | 'rootId' | 'variants' | 'activeVariantId' | 'selectedNodeId'>;
export interface ProjectView { nodeId: string; variantId: string; templateId?: string }

const BUTTON = 'inline-flex min-h-9 shrink-0 items-center gap-2 rounded-md px-3 text-sm font-medium focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2';
const PRIMARY_BUTTON = `${BUTTON} bg-blue-600 text-white hover:bg-blue-700`;
const SECONDARY_BUTTON = `${BUTTON} border border-slate-300 bg-white text-slate-800 hover:bg-slate-50`;
/** The size the editor's touch rules give controls once it mounts underneath, from the start, so nothing shifts then. */
const TOUCH_CONTROLS = '[&_nav_button]:min-h-11 [&_nav_button]:min-w-11 [&_nav_select]:min-h-11 [&_nav_select]:text-base';
/** Keys the view-only editor needs for its buttons and sheets. None of them edits in the editor waiting underneath. */
const EDITOR_KEYS = new Set(['Tab', 'Enter', ' ', 'Escape']);

/** A gallery project still being stored: `performance.now()` when that began, how long it should take, and whether the
 * full editor is ready to take over. */
export interface ViewerWait { startedAt: number; estimateMs: number; ready: boolean }

interface ProjectViewerProps {
  projectId: string;
  name: string;
  project: ViewableProject;
  wait?: ViewerWait;
  /** The page and variant now shown, reported only once the user has changed one. */
  onViewChange(view: ProjectView): void;
  /** Leave for the full editor. Never called while a `wait` is not ready. */
  onEdit(): void;
}

/** A project's pages, to read and not to edit. Every gallery project opens here and stays until the user chooses Edit;
 * the editor's View button comes back to it. Nothing here can edit, so leaving or a failed save never costs work.
 * Pages, their order and their links follow the PDF export. */
export function ProjectViewer({ projectId, name, project, wait, onViewChange, onEdit }: ProjectViewerProps) {
  const pages = useMemo(() => computePageOrder(project), [project]);
  const pageIndex = useMemo(() => new Map(pages.map((id, index) => [id, index])), [pages]);
  const pageFor = useCallback((id: string | undefined): string | undefined => {
    const node = id !== undefined && Object.hasOwn(project.nodes, id) ? resolveReferenceNode(project.nodes[id], project.nodes) : undefined;
    return node && pageIndex.has(node.id) ? node.id : undefined;
  }, [project, pageIndex]);
  const [view, setView] = useState<ProjectView>(() => ({ nodeId: pageFor(project.selectedNodeId) ?? pages[0], variantId: project.activeVariantId }));
  const show = useCallback((patch: Partial<ProjectView>) => {
    const next = { ...view, ...patch };
    setView(next); onViewChange(next);
  }, [view, onViewChange]);

  const [editorState, setEditorState] = useState<AppState>();
  const touch = useEditorFormFactor().input === 'touch';
  const editorArea = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null);
  const edit = () => {
    if (!wait || wait.ready) { onEdit(); return; }
    // The loader fills in what an older or partial project lacks, on its own copy.
    const state = loadProjectState(project).state;
    editorView.current = view;
    setEditorState({ ...state, viewMode: 'hierarchy', activeVariantId: view.variantId, selectedNodeId: view.nodeId, selectedNodeIds: [view.nodeId] });
  };
  const inEditor = editorState !== undefined;
  useEffect(() => { (inEditor ? editorArea : heading).current?.focus({ preventScroll: true }); }, [inEditor]);
  // Whoever is in the view-only editor asked to edit: the full one takes over as soon as it can.
  const takeOver = inEditor && wait?.ready === true, latestEdit = useRef(onEdit);
  useLayoutEffect(() => { latestEdit.current = onEdit; });
  useLayoutEffect(() => { if (takeOver) latestEdit.current(); }, [takeOver]);
  const editorView = useRef<ProjectView>(view);
  const backToPages = () => {
    setEditorState(undefined);
    const { nodeId, variantId } = editorView.current;
    show({ nodeId: pageFor(nodeId) ?? view.nodeId, variantId });
  };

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
      // A dialog of the page above the viewer, such as the one about leaving with unsaved work.
      if (!inEditor && event.target instanceof Element && event.target.closest('[role="dialog"], [role="alertdialog"]')) return;
      if (inEditor && EDITOR_KEYS.has(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) return;
      event.stopImmediatePropagation();
      if (!inEditor) keys.current(event);
    };
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [inEditor]);

  if (editorState) return (
    // Below the editor's own sheets and dialogs, which open at the end of the page at z-50.
    <main className="fixed inset-0 z-40 flex flex-col bg-white text-slate-900" aria-labelledby="project-viewer-heading">
      <header className="border-b border-slate-200 px-4 pb-2 pt-3">
        <div className="flex items-center justify-between gap-4">
          <h1 id="project-viewer-heading" className="min-w-0 truncate text-sm font-semibold">{name}</h1>
          <button type="button" onClick={backToPages} title="Back to the pages" className={SECONDARY_BUTTON}><Eye size={16} aria-hidden="true" /> View</button>
        </div>
        {wait && <WaitProgress {...wait} message="Just looking for now. Editing unlocks in a moment." />}
      </header>
      <div ref={editorArea} tabIndex={-1} role="region" aria-label="Editor, view only" className="min-h-0 flex-1 outline-none">
        <ViewOnlyEditor projectId={projectId} name={name} initialState={editorState} onViewChange={next => { editorView.current = next; onViewChange(next); }} />
      </div>
    </main>
  );
  return (
    <main className={clsx('fixed inset-0 z-[90] flex flex-col bg-slate-200 text-slate-900', touch && TOUCH_CONTROLS)} aria-labelledby="project-viewer-heading">
      <header className="bg-white px-4 pb-2 pt-3">
        <h1 ref={heading} tabIndex={-1} id="project-viewer-heading" className="truncate text-sm font-semibold outline-none">{name}</h1>
        {wait && <WaitProgress {...wait} message="Look around while we get your editor ready." />}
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
        <button type="button" onClick={edit} className={PRIMARY_BUTTON}><Pencil size={16} aria-hidden="true" /> Edit</button>
      </nav>
      <div ref={area} className="flex min-h-0 flex-1 items-center justify-center overflow-hidden">
        {template ? (
          <ReadOnlyPagePreview key={`${view.variantId}:${view.nodeId}`} testId="project-viewer-page" template={template} elements={elements}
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

function PageButton({ label, target, onShow, children }: { label: string; target: string | undefined; onShow(id: string): void; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={target === undefined} onClick={() => { if (target !== undefined) onShow(target); }}
      className="inline-flex size-9 shrink-0 items-center justify-center rounded-md text-slate-700 hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-30">
      {children}
    </button>
  );
}

/** Exports the shown variant. It yields between pages so the viewer stays usable, and carries on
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
      trackEvent('pdf_exported', { source: 'viewer' });
    } catch (error) {
      console.error('Could not export the PDF from the viewer:', error);
      setFailed(true);
    } finally { setPercent(undefined); }
  };
  return <>
    <button type="button" onClick={() => { void download(); }} disabled={busy} className={clsx(SECONDARY_BUTTON, 'tabular-nums disabled:cursor-wait disabled:opacity-80')}>
      {busy ? <LoaderCircle size={16} className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Download size={16} aria-hidden="true" />}
      {busy ? `Making PDF, ${percent}%` : 'Download PDF'}
    </button>
    {failed && <p role="alert" className="text-red-700">The PDF could not be made. Try again.</p>}
  </>;
}

/** The wait for the editor: a light phrase, the time left, what the reader can do meanwhile, and a bar. It keeps its
 * height once the editor is ready, so the page being read does not move. */
function WaitProgress({ startedAt, estimateMs, ready, message }: ViewerWait & { message: string }) {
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
    <div className="mt-0.5 flex justify-between gap-x-4 text-sm text-slate-800">
      {ready ? <span className="font-medium">Your editor is ready</span> : <WaitingPhrase className="min-w-0 truncate font-medium" />}
      {!ready && <span aria-hidden="true" className="shrink-0">{timeLeft}</span>}
    </div>
    <p role="status" className="text-sm text-slate-600">{ready ? 'Keep reading, or choose Edit to begin.' : message}</p>
    <div role={ready ? undefined : 'progressbar'} aria-label={ready ? undefined : 'Getting the editor ready'} aria-valuemin={ready ? undefined : 0} aria-valuemax={ready ? undefined : 100}
      aria-valuenow={ready ? undefined : Math.round(progress * 100)} aria-valuetext={ready ? undefined : timeLeft}
      className={clsx('mt-2 h-1 overflow-hidden rounded-full', ready ? 'invisible' : 'bg-slate-200')}>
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
    minWidth: 0, minHeight: 0, // The editor's 44px touch targets would make neighbouring links overlap.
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

/** Reports a project the viewer cannot draw, so its owner can show something else. */
export class ProjectViewerBoundary extends React.Component<{ onFailed(): void; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { console.warn('Could not show the pages of this project:', error); this.props.onFailed(); }
  render() { return this.state.failed ? null : this.props.children; }
}
