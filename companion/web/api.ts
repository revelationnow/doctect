export type SendStatus = 'making' | 'sending' | 'sent' | 'failed' | 'unsure' | 'cancelled';
export interface Send {
  id: string; galleryId: string; name: string; variantName: string; status: SendStatus; error: string | null;
  createdAt: number; sentAt: number | null; pageCount: number | null;
}
export interface GalleryCard { id: string; name: string; author: string; thumbnailId: string | null; pageCount: number | null }
export interface GalleryDetail { id: string; name: string; author: string; description: string; previews: { id: string }[] }

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly sends?: Send[]) { super(message); }
}

/** Called when the server says the session has ended. */
let onSignedOut = () => {};
export const whenSignedOut = (callback: () => void) => { onSignedOut = callback; };

async function call(method: string, path: string, body?: object | ArrayBuffer, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = method === 'GET' ? {} : { 'X-Companion': '1' };
  if (body !== undefined) headers['Content-Type'] = body instanceof ArrayBuffer ? 'application/pdf' : 'application/json';
  const payload = body === undefined || body instanceof ArrayBuffer ? body as ArrayBuffer | undefined : JSON.stringify(body);
  let response: Response;
  try {
    response = await fetch(path, { method, headers, body: payload, signal });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('The companion server could not be reached. Is it running?', 0);
  }
  if (response.ok) return response;
  const answer = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== '/api/login') onSignedOut();
  throw new ApiError(answer.error ?? 'Something went wrong on the server.', response.status, answer.code, answer.sends);
}
const json = async <T,>(method: string, path: string, body?: object, signal?: AbortSignal): Promise<T> => (await call(method, path, body, signal)).json();
const id = encodeURIComponent;

export const api = {
  session: () => json<{ needsSetup: boolean; signedIn: boolean }>('GET', '/api/session'),
  setup: (setupCode: string, password: string) => json('POST', '/api/setup', { setupCode, password }),
  login: (password: string) => json('POST', '/api/login', { password }),
  logout: () => call('POST', '/api/logout'),

  tablet: () => json<{ paired: boolean; model: string | null }>('GET', '/api/tablet'),
  pair: (code: string) => json('POST', '/api/tablet/pair', { code }),
  setModel: (model: string) => json('PUT', '/api/tablet/model', { model }),
  unpair: () => call('DELETE', '/api/tablet'),
  folders: async () => (await json<{ folders: { id: string; path: string }[] }>('GET', '/api/tablet/folders')).folders,

  search: (query: Record<string, string>, signal?: AbortSignal) =>
    json<{ items: GalleryCard[]; page: number; hasMore: boolean; total: number }>('GET', `/api/gallery?${new URLSearchParams(query)}`, undefined, signal),
  facets: () => json<{ categories: { key: string; label: string; count: number }[] }>('GET', '/api/gallery/facets'),
  planner: async (galleryId: string) => (await json<{ project: GalleryDetail }>('GET', `/api/gallery/${id(galleryId)}`)).project,
  project: async (galleryId: string): Promise<{ commitId: string; state: unknown }> => {
    const response = await call('GET', `/api/gallery/${id(galleryId)}/project`);
    return { commitId: decodeURIComponent(response.headers.get('X-Commit-Id') ?? ''), state: (await response.json()).state };
  },

  sends: async () => (await json<{ sends: Send[] }>('GET', '/api/sends')).sends,
  send: async (sendId: string) => (await json<{ send: Send }>('GET', `/api/sends/${id(sendId)}`)).send,
  start: (request: { galleryId: string; commitId: string; variantId: string; folderId: string | null; allowDuplicate: boolean }) =>
    json<{ send: Send; maxPdfBytes: number }>('POST', '/api/sends', request),
  givePdf: async (sendId: string, bytes: ArrayBuffer, pages: number): Promise<Send> =>
    (await (await call('PUT', `/api/sends/${id(sendId)}/pdf?pages=${pages}`, bytes)).json()).send,
  retry: (sendId: string, force: boolean) => json('POST', `/api/sends/${id(sendId)}/retry`, { force }),
  cancel: (sendId: string) => call('POST', `/api/sends/${id(sendId)}/cancel`),
};
