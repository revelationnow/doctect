import React from 'react';
import 'fake-indexeddb/auto';
import { act, cleanup, render } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EditorPage } from '../../pages/EditorPage';
import type { EditorOpenAt } from '../../services/galleryOpen';
import { makeIncrementalProject } from '../helpers/incrementalFixtures';
import { createNormalizedAppHarness } from '../helpers/normalizedAppHarness';

vi.mock('../../components/AccountMenu', () => ({ AccountMenu: () => null }));
vi.mock('../../components/cloud/CloudMenu', () => ({ CloudMenu: () => null }));
vi.mock('../../services/analytics', () => ({ trackEvent: vi.fn() }));
let h: Awaited<ReturnType<typeof createNormalizedAppHarness>>, setOpenAt: (value: EditorOpenAt) => void;

function Host() {
  const [openAt, set] = React.useState<EditorOpenAt>(); setOpenAt = set;
  return <EditorPage store={h.store} initialWorkspace={h.ready.snapshot} initialWarnings={[]} openAt={openAt} />;
}
beforeEach(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ font: '', measureText: (value: string) => ({ width: value.length * 6 }) } as CanvasRenderingContext2D);
  const project = makeIncrementalProject(2), state = project.initialState;
  state.nodes.root.children = ['second'];
  state.nodes.second = { ...structuredClone(state.nodes.root), id: 'second', parentId: 'root', type: 'page-1', title: 'Second', children: [] };
  state.variants.dark = { ...structuredClone(state.variants.default), id: 'dark', name: 'Dark' };
  state.viewMode = 'templates';
  h = await createNormalizedAppHarness(project);
  render(<RouterProvider router={createMemoryRouter([{ path: '/', element: <Host /> }])} />);
});
afterEach(() => { cleanup(); h?.dispose(); vi.restoreAllMocks(); });
const saved = () => h.editing.readProject(h.project.id).initialState;

it('moves the open project to the page and variant the viewer was left on, in page view, and saves it as a preference only', async () => {
  h.messages.length = 0;
  await act(async () => { setOpenAt({ projectId: h.project.id, nodeId: 'second', variantId: 'dark' }); });
  await act(async () => { await h.editing.flush(); });
  expect(saved()).toMatchObject({ selectedNodeId: 'second', viewMode: 'hierarchy', activeVariantId: 'dark' });
  expect(h.messages.map(value => value.request.type).filter(type => ['document-batch', 'structural-command', 'replace-document'].includes(type))).toEqual([]);
});

it('stays in template view on the template and preview page the viewer was left on', async () => {
  await act(async () => { setOpenAt({ projectId: h.project.id, nodeId: 'second', variantId: 'dark', templateId: 'page-1' }); });
  await act(async () => { await h.editing.flush(); });
  expect(saved()).toMatchObject({ viewMode: 'templates', activeVariantId: 'dark', selectedTemplateId: 'page-1' });
});

it('ignores a position meant for another project or a page that does not exist', async () => {
  const { selectedNodeId, activeVariantId, viewMode } = saved();
  await act(async () => { setOpenAt({ projectId: 'someone-else', nodeId: 'second', variantId: 'dark' }); });
  await act(async () => { setOpenAt({ projectId: h.project.id, nodeId: 'gone', variantId: 'gone' }); });
  await act(async () => { await h.editing.flush(); });
  expect(saved()).toMatchObject({ selectedNodeId, activeVariantId, viewMode });
});
