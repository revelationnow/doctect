import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CURRENT_SCHEMA_VERSION } from '../../services/migration';
import { ProjectViewer, ProjectViewerBoundary, type ViewableProject } from '../../components/workspace/ProjectViewer';

const generatePDF = vi.hoisted(() => vi.fn());
vi.mock('../../services/pdfService', () => ({ generatePDF }));
vi.mock('../../services/analytics', () => ({ trackEvent: vi.fn() }));

const element = (id: string, patch: Record<string, unknown> = {}) => ({ id, type: 'text', text: id, x: 10, y: 10, w: 80, h: 20, rotation: 0, fill: '', stroke: '',
  strokeWidth: 0, opacity: 1, fontSize: 12, ...patch });
const template = (id: string, elements: unknown[]) => ({ id, name: id, width: 400, height: 600, layers: [], elements });
const node = (id: string, type: string, parentId: string | null, children: string[] = [], extra = {}) => ({ id, type, parentId, children, title: `Page ${id}`, data: {}, ...extra });

const dayElements = [element('next', { linkTarget: 'sibling', linkValue: '1' }), element('up', { linkTarget: 'parent' }),
  element('web', { linkTarget: 'url', linkValue: 'https://example.com/a' }), element('bad', { linkTarget: 'url', linkValue: 'javascript:alert(1)' })];
const grid = element('grid', { type: 'grid', w: 50, h: 20, y: 100, gridConfig: { cols: 2, gapX: 0, gapY: 0, sourceType: 'current', displayField: '{{title}}', offsetStart: 1 } });
const project = (patch: Partial<ViewableProject> = {}): ViewableProject => ({
  schemaVersion: CURRENT_SCHEMA_VERSION, rootId: 'root', selectedNodeId: 'root', selectedTemplateId: 'day', activeVariantId: 'light',
  nodes: { root: node('root', 'year', null, ['a', 'b', 'ref']), a: node('a', 'day', 'root'), b: node('b', 'day', 'root'), ref: node('ref', 'day', 'root', [], { referenceId: 'a' }) },
  variants: { light: { id: 'light', name: 'Light', templates: { year: template('year', [grid]), day: template('day', dayElements) } },
    dark: { id: 'dark', name: 'Dark', templates: { day: template('day', [element('dark-only')]) } } }, ...patch,
} as unknown as ViewableProject);

const show = (value = project(), props = {}) => {
  const onViewChange = vi.fn(), onEdit = vi.fn(), wait = { startedAt: performance.now(), estimateMs: 17_000, ready: false };
  const element = (more = {}) => <ProjectViewer projectId="proj_1" name="Planner" project={value} wait={wait} onViewChange={onViewChange} onEdit={onEdit} {...props} {...more} />;
  const view = render(element());
  return { onViewChange, onEdit, ...view, becomeReady: () => view.rerender(element({ wait: { ...wait, ready: true } })) };
};
const pageText = () => screen.getByRole('navigation', { name: 'Pages' }).textContent;

beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ font: '', measureText: (value: string) => ({ width: value.length * 6 }) } as CanvasRenderingContext2D); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('shows the selected page with what to do meanwhile, a progress bar and rough time left', () => {
  const { onViewChange } = show();
  expect(screen.getByRole('heading', { name: 'Planner' })).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent('Look around while we get your editor ready.');
  expect(screen.getByRole('progressbar', { name: 'Getting the editor ready' })).toHaveAttribute('aria-valuetext', 'About 15 seconds left');
  expect(screen.getByText('About 15 seconds left')).toBeVisible();
  expect(pageText()).toContain('Page root (1 of 3)');
  expect(onViewChange).not.toHaveBeenCalled();
});

it('advances the bar and wording as time passes, and never completes', async () => {
  vi.useFakeTimers();
  show();
  const bar = screen.getByRole('progressbar');
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
  expect(screen.getByText('A few seconds left')).toBeVisible();
  const partway = Number(bar.getAttribute('aria-valuenow'));
  expect(partway).toBeGreaterThan(55);
  await act(async () => { await vi.advanceTimersByTimeAsync(110_000); });
  expect(screen.getByText('Taking a little longer than usual')).toBeVisible();
  expect(Number(bar.getAttribute('aria-valuenow'))).toBeGreaterThan(partway);
  expect(Number(bar.getAttribute('aria-valuenow'))).toBeLessThan(100);
});

it('turns pages with the buttons and the keyboard, skipping reference nodes, and stops at both ends', () => {
  const { onViewChange } = show();
  expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  expect(pageText()).toContain('Page a (2 of 3)');
  expect(onViewChange).toHaveBeenLastCalledWith({ nodeId: 'a', variantId: 'light' });
  fireEvent.keyDown(document.body, { key: 'ArrowRight' });
  expect(pageText()).toContain('Page b (3 of 3)');
  expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  fireEvent.keyDown(document.body, { key: 'ArrowRight' });
  fireEvent.keyDown(document.body, { key: 'Home' });
  expect(pageText()).toContain('Page root');
});

it('follows page links and grid cells, resolving references, and hides a link that leads nowhere', () => {
  show();
  const cells = screen.getAllByRole('button', { name: /^Go to Page/ });
  expect(cells.map(cell => cell.getAttribute('aria-label'))).toEqual(['Go to Page a', 'Go to Page b', 'Go to Page a']);
  // One leading empty cell: the first item sits in the second column.
  expect(cells[0]).toHaveStyle({ left: '60px', top: '100px' });
  expect(cells[1]).toHaveStyle({ left: '10px', top: '120px' });
  // Not grown by the editor's touch target rule, which would overlap neighbours.
  expect(cells[0]).toHaveStyle({ width: '50px', height: '20px', minWidth: '0', minHeight: '0' });
  fireEvent.click(cells[1]);
  expect(pageText()).toContain('Page b');
  fireEvent.click(screen.getAllByRole('button', { name: 'Go to Page root' })[0]);
  expect(pageText()).toContain('Page root');
});

it('does not draw an internal link with no target, as the PDF does not', () => {
  const value = project({ selectedNodeId: 'b' }); value.nodes.root.children = ['a', 'b'];
  show(value);
  expect(pageText()).toContain('Page b');
  expect(screen.queryByText('next')).not.toBeInTheDocument();
  expect(screen.getByText('up')).toBeInTheDocument();
});

it('leaves out a grid with no items instead of drawing the editor placeholder cells', () => {
  const value = project(); value.nodes.root.children = [];
  const { container } = show(value);
  expect(container.querySelector('[data-element-id="grid"]')).toBeNull();
});

it('opens web links in a new tab and ignores unsafe ones', () => {
  show(project({ selectedNodeId: 'a' }));
  const links = screen.getAllByRole('link');
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAttribute('href', 'https://example.com/a');
  expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
});

it('switches variant in place, and explains a page the variant does not design', () => {
  const { onViewChange } = show(project({ selectedNodeId: 'a' }));
  fireEvent.change(screen.getByRole('combobox', { name: 'Variant' }), { target: { value: 'dark' } });
  expect(screen.getByText('dark-only')).toBeInTheDocument();
  expect(onViewChange).toHaveBeenLastCalledWith({ nodeId: 'a', variantId: 'dark' });
  fireEvent.keyDown(document.body, { key: 'Home' });
  expect(screen.getByText('This variant has no design for this page.')).toBeVisible();
});

it('downloads the variant being shown as a PDF, with progress, and can be used again after a failure', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let finish!: () => void, fail!: (error: Error) => void, onPage!: (done: number, total: number) => Promise<void>;
  generatePDF.mockImplementation((_state, options) => { onPage = options.onPage; return new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; }); });
  const value = project({ selectedNodeId: 'a' }); show(value);
  fireEvent.change(screen.getByRole('combobox', { name: 'Variant' }), { target: { value: 'dark' } });
  fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }));
  await waitFor(() => expect(generatePDF).toHaveBeenCalledWith(value, expect.objectContaining({ variantId: 'dark', projectName: 'Planner' })));
  expect(screen.getByRole('button', { name: /^Making PDF/ })).toBeDisabled();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); await onPage(1, 4); });
  expect(screen.getByRole('button', { name: 'Making PDF, 25%' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  expect(pageText()).toContain('Page b');
  await act(async () => { fail(Error('No fonts')); });
  expect(screen.getByRole('alert')).toHaveTextContent('The PDF could not be made. Try again.');
  fireEvent.click(screen.getByRole('button', { name: 'Download PDF' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  await waitFor(() => expect(generatePDF).toHaveBeenCalledTimes(2));
  await act(async () => { finish(); });
  expect(screen.getByRole('button', { name: 'Download PDF' })).toBeEnabled();
});

it('starts at the root when the saved selection is not a page', () => {
  show(project({ selectedNodeId: 'missing' }));
  expect(pageText()).toContain('Page root (1 of 3)');
});

it('keeps every key press away from the editor mounted underneath', () => {
  const shortcut = vi.fn();
  window.addEventListener('keydown', shortcut);
  try {
    const { unmount } = show();
    for (const key of ['Delete', 'ArrowLeft', 'a']) fireEvent.keyDown(document.body, { key });
    fireEvent.keyDown(document.body, { key: 'v', ctrlKey: true });
    expect(shortcut).not.toHaveBeenCalled();
    unmount();
    fireEvent.keyDown(document.body, { key: 'Delete' });
    expect(shortcut).toHaveBeenCalledTimes(1);
  } finally { window.removeEventListener('keydown', shortcut); }
});

it('reports a project it cannot draw', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {}), failed = vi.fn();
  render(<ProjectViewerBoundary onFailed={failed}>
    <ProjectViewer projectId="proj_1" name="Broken" project={project({ nodes: {} })} onViewChange={() => {}} onEdit={() => {}} />
  </ProjectViewerBoundary>);
  expect(failed).toHaveBeenCalledTimes(1); expect(warn).toHaveBeenCalled();
});

const toEditor = () => fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
const area = () => within(screen.getByRole('region', { name: 'Editor, view only' }));

it('rotates light phrases that screen readers skip, and keeps the plain line still', async () => {
  vi.useFakeTimers(); show();
  const phrase = () => screen.getByTestId('waiting-phrase');
  const first = phrase().textContent;
  expect(phrase()).toHaveAttribute('aria-hidden', 'true');
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(phrase().textContent).not.toBe(first);
  expect(screen.getByRole('status')).toHaveTextContent('Look around while we get your editor ready.');
});

it('stays on the page once the editor is ready, until Edit is chosen', () => {
  const { onEdit, becomeReady } = show();
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  becomeReady();
  expect(pageText()).toContain('Page a (2 of 3)');
  expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  expect(screen.queryByTestId('waiting-phrase')).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Keep reading, or choose Edit to begin.');
  expect(onEdit).not.toHaveBeenCalled();
  toEditor();
  expect(onEdit).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('region', { name: 'Editor, view only' })).not.toBeInTheDocument();
});

it('hands over by itself from the view-only editor, which was opened to edit', () => {
  const { onEdit, becomeReady } = show();
  toEditor(); expect(onEdit).not.toHaveBeenCalled();
  becomeReady(); expect(onEdit).toHaveBeenCalledTimes(1);
});

it('goes back from the view-only editor to the page being looked at there, and then waits for Edit', () => {
  const { onEdit, onViewChange, becomeReady } = show();
  toEditor(); fireEvent.click(area().getAllByText('Page b')[0]);
  fireEvent.click(screen.getByRole('button', { name: 'View' }));
  expect(pageText()).toContain('Page b (3 of 3)');
  expect(onViewChange).toHaveBeenLastCalledWith({ nodeId: 'b', variantId: 'light' });
  becomeReady(); expect(onEdit).not.toHaveBeenCalled();
});

it('shows no wait for a project that is already open', () => {
  const { onEdit } = show(project(), { wait: undefined });
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  toEditor(); expect(onEdit).toHaveBeenCalledTimes(1);
});

it('opens the editor view only on the page and variant being read, with the save progress kept, and follows picks', () => {
  const { onViewChange } = show(project({ selectedNodeId: 'a' }));
  fireEvent.change(screen.getByRole('combobox', { name: 'Variant' }), { target: { value: 'dark' } });
  toEditor();
  expect(screen.getByRole('progressbar', { name: 'Getting the editor ready' })).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent('Just looking for now. Editing unlocks in a moment.');
  expect(area().getByTestId('editor-canvas')).toHaveTextContent('dark-only');
  expect(area().getByRole('button', { name: 'Export PDF' })).toBeEnabled();
  onViewChange.mockClear();
  fireEvent.click(area().getByText('Page b'));
  expect(onViewChange).toHaveBeenLastCalledWith({ nodeId: 'b', variantId: 'dark' });
  fireEvent.click(area().getByRole('button', { name: 'Templates' }));
  expect(onViewChange).toHaveBeenLastCalledWith(expect.objectContaining({ variantId: 'dark', templateId: 'day' }));
});

it('exports the PDF of the variant shown from the view-only editor', async () => {
  generatePDF.mockReset().mockResolvedValue(undefined);
  show(); toEditor();
  fireEvent.click(area().getByRole('button', { name: 'Export PDF' }));
  await waitFor(() => expect(generatePDF).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ variantId: 'light', projectName: 'Planner', onPage: expect.any(Function) })));
});

it('changes nothing in the project, whatever is pressed in the view-only editor', async () => {
  generatePDF.mockReset().mockResolvedValue(undefined);
  vi.spyOn(window, 'confirm').mockReturnValue(true); vi.spyOn(window, 'alert').mockImplementation(() => {});
  const value = project({ selectedNodeId: 'a' }), before = structuredClone(value);
  show(value); toEditor();
  const shown = () => [...document.querySelectorAll('[data-node-id], [data-template-id]')].map(row => row.textContent);
  const sweep = () => {
    // Every control, including the ones shown switched off: `inert` only stops real input, not these events.
    for (let index = 0; index < area().queryAllByRole('button', { hidden: true }).length; index++) {
      const button = area().queryAllByRole('button', { hidden: true })[index];
      if (!/^(Hierarchy|Templates)$/.test(button.textContent!.trim()) && !/^Hide /.test(button.title)) fireEvent.click(button);
    }
    for (const input of screen.getByRole('region').querySelectorAll('input:not([type=file])')) { fireEvent.change(input, { target: { value: '7' } }); fireEvent.blur(input); }
    for (const drawn of document.querySelectorAll('[data-element-id]')) {
      fireEvent.doubleClick(drawn); fireEvent.contextMenu(drawn);
      fireEvent.mouseDown(drawn, { clientX: 20, clientY: 20 }); fireEvent.mouseMove(document, { clientX: 90, clientY: 90 }); fireEvent.mouseUp(document);
    }
    for (const key of ['Delete', 'Backspace', 'ArrowLeft']) fireEvent.keyDown(document.body, { key });
    for (const key of ['z', 'y', 'x', 'v', 'd']) fireEvent.keyDown(document.body, { key, ctrlKey: true });
  };
  const pages = shown(); expect(pages).toHaveLength(4);
  sweep(); expect(shown()).toEqual(pages);
  fireEvent.click(area().getByRole('button', { name: 'Templates' }));
  const templates = shown(); expect(templates).toEqual(['year', 'day']);
  sweep(); expect(shown()).toEqual(templates);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(document.querySelector('[contenteditable=true]')).toBeNull();
  expect(value).toEqual(before);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 80)); });
  for (const [exported] of generatePDF.mock.calls) expect(exported).toMatchObject({ nodes: before.nodes });
});

it('keeps editing keys from the editor underneath, and lets the view-only one have its own', () => {
  show(); toEditor();
  const reached: string[] = [], listener = (event: KeyboardEvent) => reached.push(event.key);
  window.addEventListener('keydown', listener);
  for (const key of ['Delete', 'a', 'ArrowRight', 'Tab', 'Escape']) fireEvent.keyDown(document.body, { key });
  fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
  window.removeEventListener('keydown', listener);
  expect(reached).toEqual(['Tab', 'Escape']);
});
