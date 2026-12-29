import React from 'react';
import { act, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../../companion/web/App';
import { orderVariants } from '../../../companion/web/variants';

configure({ asyncUtilTimeout: 5000 }); // The full suite shares a busy machine.
const pdf = vi.hoisted(() => ({ make: vi.fn() }));
vi.mock('../../../companion/web/makePdf', () => ({ makePdf: pdf.make }));

const template = (width: number, height: number) => ({ page: { id: 'page', name: 'Page', width, height, elements: [] } });
const state = {
  schemaVersion: 12,
  nodes: { root: { id: 'root', parentId: null, type: 'page', title: 'x', data: {}, children: [] } }, rootId: 'root', activeVariantId: 'pro',
  variants: {
    pro: { id: 'pro', name: 'Paper Pro - Light', templates: template(509, 679) },
    move: { id: 'move', name: 'Paper Pro Move - Light', templates: template(260, 463) },
  },
};
type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };
let routes: Record<string, (body: any) => Answer>, calls: { key: string; body: any }[];
const send = (over = {}) => ({ id: 's1', galleryId: 'g1', name: 'Daylight 2027', variantName: 'Paper Pro Move - Light', status: 'making', error: null, createdAt: 1, sentAt: null, pageCount: 2, ...over });

beforeEach(() => {
  vi.stubGlobal('scrollTo', vi.fn());
  calls = []; window.location.hash = '';
  pdf.make.mockReset().mockResolvedValue({ bytes: new ArrayBuffer(8), pageCount: 2 });
  routes = {
    'GET /api/session': () => ({ body: { needsSetup: false, signedIn: true } }),
    'GET /api/tablet': () => ({ body: { paired: true, model: 'rm_pp_move' } }),
    'GET /api/tablet/folders': () => ({ body: { folders: [{ id: 'f1', path: 'Planners' }] } }),
    'GET /api/gallery/facets': () => ({ body: { categories: [{ key: 'planners', label: 'Planners', count: 1 }] } }),
    'GET /api/gallery': () => ({ body: { items: [{ id: 'g1', name: 'Daylight 2027', author: 'anoop', thumbnailId: 't1', pageCount: 1203 }], page: 0, hasMore: false, total: 1 } }),
    'GET /api/gallery/g1': () => ({ body: { project: { id: 'g1', name: 'Daylight 2027', author: 'anoop', description: 'A year of daylight', previews: [{ id: 't1', nodeId: null }] } } }),
    'GET /api/gallery/g1/project': () => ({ body: { name: 'Daylight 2027', state }, headers: { 'X-Commit-Id': 'c1' } }),
    'GET /api/sends': () => ({ body: { sends: [] } }),
    'POST /api/sends': () => ({ status: 201, body: { send: send(), maxPdfBytes: 1000 } }),
    'PUT /api/sends/s1/pdf': () => ({ status: 202, body: { send: send({ status: 'sending' }) } }),
    'GET /api/sends/s1': () => ({ body: { send: send({ status: 'sent' }) } }),
    'POST /api/sends/s1/cancel': () => ({ body: { send: send({ status: 'cancelled' }) } }),
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${String(url).split('?')[0]}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ key, body });
    if ((init.method ?? 'GET') !== 'GET') expect(new Headers(init.headers).get('X-Companion')).toBe('1');
    const { status = 200, body: answer, headers } = routes[key]?.(body) ?? { status: 404, body: { error: `no route ${key}` } };
    return new Response(status === 204 ? null : JSON.stringify(answer ?? {}), { status, headers });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });
const made = (key: string) => calls.filter(call => call.key === key);
const openPlanner = async () => {
  window.location.hash = '#/planner/g1';
  render(<App />);
  const button = await screen.findByRole('button', { name: 'Send to tablet' });
  await waitFor(() => expect(button).toBeEnabled()); // Once the planner itself is loaded.
  return button;
};

it('puts versions with the shape of the chosen tablet first', () => {
  expect(orderVariants(state as any, 'rm_pp_move').map(item => [item.name, item.matches])).toEqual([['Paper Pro Move - Light', true], ['Paper Pro - Light', false]]);
  expect(orderVariants(state as any, 'rm_pp').map(item => item.id)).toEqual(['pro', 'move']);
  expect(orderVariants(state as any, null).map(item => item.id)).toEqual(['pro', 'move']);
});

describe('getting started', () => {
  it('asks for the setup code and a password', async () => {
    let ready = false;
    routes['GET /api/session'] = () => ({ body: { needsSetup: !ready, signedIn: ready } });
    routes['POST /api/setup'] = () => { ready = true; return { body: { ok: true } }; };
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Setup code'), { target: { value: ' abc ' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'long enough password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set password' }));
    expect(await screen.findByRole('link', { name: /Daylight 2027/ })).toBeVisible();
    expect(made('POST /api/setup')[0].body).toEqual({ setupCode: 'abc', password: 'long enough password' });
  });

  it('shows why a sign-in failed', async () => {
    routes['GET /api/session'] = () => ({ body: { needsSetup: false, signedIn: false } });
    routes['POST /api/login'] = () => ({ status: 401, body: { error: 'That password is not right.' } });
    render(<App />);
    fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That password is not right.');
  });

  it('explains what pairing gives away before asking for the code', async () => {
    let paired = false;
    routes['GET /api/tablet'] = () => ({ body: { paired, model: null } });
    routes['POST /api/tablet/pair'] = () => { paired = true; return { body: { paired } }; };
    routes['PUT /api/tablet/model'] = () => ({ body: { model: 'rm_pp_move' } });
    render(<App />);
    const warning = await screen.findByText(/access to your whole reMarkable account/);
    const code = screen.getByLabelText('One-time code');
    expect(warning.compareDocumentPosition(code) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Your tablet'), { target: { value: 'rm_pp_move' } });
    fireEvent.change(code, { target: { value: 'abcdefgh' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    expect(await screen.findByRole('link', { name: /Daylight 2027/ })).toBeVisible();
    expect(made('PUT /api/tablet/model')[0].body).toEqual({ model: 'rm_pp_move' });
  });
});

it('searches the gallery', async () => {
  render(<App />);
  expect(await screen.findByRole('link', { name: /Daylight 2027/ })).toHaveAttribute('href', '#/planner/g1');
  routes['GET /api/gallery'] = () => ({ body: { items: [], page: 0, hasMore: false, total: 0 } });
  fireEvent.change(screen.getByLabelText('Search the gallery'), { target: { value: 'zzz' } });
  expect(await screen.findByText('Nothing matches. Try fewer words or another category.')).toBeVisible();
});

describe('sending', () => {
  it('goes from the chosen version to the tablet', async () => {
    let finish!: (value: unknown) => void;
    pdf.make.mockImplementation((project, variant, { onProgress }) => { onProgress(1, 2); return new Promise(resolve => { finish = resolve; }); });
    const button = await openPlanner();
    expect(screen.getByLabelText('Version')).toHaveDisplayValue('Paper Pro Move - Light');
    fireEvent.change(await screen.findByLabelText('Folder'), { target: { value: 'f1' } });
    fireEvent.click(button);
    expect(await screen.findByText('Keep this tab open until the PDF is made.')).toBeVisible();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving); expect(leaving.defaultPrevented).toBe(true);
    await act(async () => { finish({ bytes: new ArrayBuffer(8), pageCount: 2 }); });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sent. It appears on your tablet after its next sync.'), { timeout: 5000 });
    expect(made('POST /api/sends')[0].body).toEqual({ galleryId: 'g1', commitId: 'c1', variantId: 'move', folderId: 'f1', allowDuplicate: false });
    const after = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(after); expect(after.defaultPrevented).toBe(false);
  });

  it('asks before sending a second copy', async () => {
    routes['POST /api/sends'] = body => (body.allowDuplicate ? { status: 201, body: { send: send(), maxPdfBytes: 1000 } }
      : { status: 409, body: { code: 'already-sent', error: 'x', sends: [send({ status: 'sent', sentAt: 1000 })] } });
    fireEvent.click(await openPlanner());
    expect(await screen.findByText(/The copy already on your tablet is not replaced/)).toBeVisible();
    expect(pdf.make).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send another copy' }));
    await waitFor(() => expect(pdf.make).toHaveBeenCalled());
  });

  it('warns about missing fonts before anything is uploaded', async () => {
    pdf.make.mockImplementation(async (project, variant, { onFontError }) => { onFontError('lato', 'bold'); return { bytes: new ArrayBuffer(8), pageCount: 2 }; });
    fireEvent.click(await openPlanner());
    expect(await screen.findByText(/lato/)).toBeVisible();
    expect(made('PUT /api/sends/s1/pdf')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(made('POST /api/sends/s1/cancel')).toHaveLength(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Send to tablet' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send anyway' }));
    await waitFor(() => expect(made('PUT /api/sends/s1/pdf')).toHaveLength(1));
  });

  it('does not upload a PDF the server would refuse', async () => {
    pdf.make.mockResolvedValue({ bytes: new ArrayBuffer(2000), pageCount: 2 });
    fireEvent.click(await openPlanner());
    expect(await screen.findByRole('alert')).toHaveTextContent(/larger than this server accepts/);
    expect(made('PUT /api/sends/s1/pdf')).toHaveLength(0);
    expect(made('POST /api/sends/s1/cancel')).toHaveLength(1);
  });

  it('cancels the send when the PDF cannot be made', async () => {
    pdf.make.mockRejectedValue(new Error('no'));
    fireEvent.click(await openPlanner());
    expect(await screen.findByRole('alert')).toHaveTextContent('The PDF could not be made.');
    expect(made('POST /api/sends/s1/cancel')).toHaveLength(1);
  });

  it('cancels the send when the user goes elsewhere in the page meanwhile', async () => {
    pdf.make.mockImplementation(() => new Promise(() => {}));
    fireEvent.click(await openPlanner());
    await screen.findByText('Keep this tab open until the PDF is made.');
    act(() => { window.location.hash = '#/sent'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await waitFor(() => expect(made('POST /api/sends/s1/cancel')).toHaveLength(1));
  });
});

it('shows the description formatted, after the Send panel, and loads nothing from it', async () => {
  routes['GET /api/gallery/g1'] = () => ({ body: { project: { id: 'g1', name: 'D', author: 'a', previews: [], description: '## Inside\n\n- **Two** pages\n\n![x](https://evil.test/x.png) [site](https://ok.test) <b>raw</b>' } } });
  const button = await openPlanner(), heading = await screen.findByRole('heading', { name: 'Inside' });
  expect(button.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole('listitem')).toHaveTextContent('Two pages');
  expect(document.querySelector('.description img')).toBeNull();
  expect(screen.getByRole('link', { name: 'site' })).toHaveAttribute('rel', 'noreferrer');
});

describe('the Sent list', () => {
  const list = async (...rows: object[]) => {
    routes['GET /api/sends'] = () => ({ body: { sends: rows } });
    window.location.hash = '#/sent';
    render(<App />);
    return within((await screen.findAllByRole('listitem'))[0]);
  };

  it('offers a failed send again, or as a download', async () => {
    routes['POST /api/sends/s1/retry'] = () => ({ status: 202, body: { send: send({ status: 'sending' }) } });
    const item = await list(send({ status: 'failed', error: 'offline' }));
    expect(item.getByText(/could not be reached/)).toBeVisible();
    expect(item.getByRole('link', { name: 'Download PDF' })).toHaveAttribute('href', '/api/sends/s1/pdf');
    fireEvent.click(item.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(made('POST /api/sends/s1/retry')[0].body).toEqual({ force: false }));
  });

  it('lets an unfinished send be dismissed', async () => {
    const item = await list(send({ status: 'making' }));
    expect(item.getByText('Being made in another tab, or left unfinished.')).toBeVisible();
    fireEvent.click(item.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(made('POST /api/sends/s1/cancel')).toHaveLength(1));
  });

  it('asks to look at the tablet when it cannot tell', async () => {
    routes['POST /api/sends/s1/retry'] = () => ({ status: 202, body: { send: send({ status: 'sending' }) } });
    const item = await list(send({ status: 'unsure', error: 'rejected' }));
    expect(item.getByText(/may already be on your tablet/)).toBeVisible();
    expect(item.getByRole('button', { name: 'Try again' })).toBeVisible();
    fireEvent.click(item.getByRole('button', { name: 'Send anyway' }));
    await waitFor(() => expect(made('POST /api/sends/s1/retry')[0].body).toEqual({ force: true }));
  });

  it('leads back to pairing when the tablet was unpaired', async () => {
    const item = await list(send({ status: 'failed', error: 'unpaired' }));
    expect(item.getByRole('link', { name: 'Pair again' })).toHaveAttribute('href', '#/tablet');
  });
});

it('returns to the sign-in when the session has ended', async () => {
  await openPlanner();
  routes['POST /api/sends'] = () => ({ status: 401, body: { error: 'Sign in first.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send to tablet' }));
  expect(await screen.findByLabelText('Password')).toBeVisible();
});
