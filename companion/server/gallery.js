// Reads the public gallery. Everything it returns was written by strangers: it is passed on as data,
// never run, and nothing outside the configured address is ever fetched.
const FILTERS = ['q', 'tags', 'category', 'format', 'sort', 'page'];
const IMAGE = /^image\/(png|jpeg|webp|gif)$/;
const READS = 3;
const SHORT_MS = 15_000, PROJECT_MS = 120_000;
const MAX_SMALL_BYTES = 10_000_000;

const MESSAGES = {
    unreachable: 'The gallery could not be reached. Try again in a few minutes.',
    'not-found': 'That planner is not in the gallery any more.',
    'too-big': 'That planner is larger than this server accepts.',
    changed: 'That planner is being updated right now. Try again in a minute.',
    'bad-answer': 'The gallery gave an unexpected answer. Check the GALLERY_URL setting.',
};

export class GalleryError extends Error {
    constructor(code) {
        super(MESSAGES[code]);
        this.name = 'GalleryError';
        this.code = code;
    }
}

export function createGallery({ baseUrl, maxProjectBytes, fetch = globalThis.fetch }) {
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;

    const read = async (path, { limit = MAX_SMALL_BYTES, ms = SHORT_MS } = {}) => {
        try {
            const response = await fetch(new URL(path, base), { redirect: 'manual', signal: AbortSignal.timeout(ms) });
            if (response.status === 404) throw new GalleryError('not-found');
            if (response.status === 429 || response.status >= 500) throw new GalleryError('unreachable');
            if (!response.ok || !response.body) throw new GalleryError('bad-answer');
            const chunks = [];
            let size = 0;
            for await (const chunk of response.body) { // Already unpacked, so this counts what memory will hold.
                size += chunk.length;
                if (size > limit) throw new GalleryError('too-big');
                chunks.push(chunk);
            }
            return { type: (response.headers.get('content-type') ?? '').split(';')[0].trim(), bytes: Buffer.concat(chunks) };
        } catch (error) {
            throw error instanceof GalleryError ? error : new GalleryError('unreachable');
        }
    };
    const parse = text => { try { return JSON.parse(text); } catch { throw new GalleryError('bad-answer'); } };
    const readJson = async path => parse((await read(path)).bytes.toString('utf8'));
    const checked = id => {
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new GalleryError('not-found');
        return id;
    };
    const commitOf = async id => {
        const commitId = (await readJson(`api/gallery/${id}`))?.project?.headCommitId;
        if (typeof commitId !== 'string' || !commitId) throw new GalleryError('bad-answer');
        return commitId;
    };

    return {
        search: async query => {
            const params = new URLSearchParams(FILTERS.filter(key => typeof query[key] === 'string' && query[key]).map(key => [key, query[key]]));
            return readJson(`api/gallery?${params}`);
        },
        facets: () => readJson('api/gallery/facets'),
        detail: async id => readJson(`api/gallery/${checked(id)}`),
        thumbnail: async id => {
            const image = await read(`api/thumbnails/${checked(id)}`);
            if (!IMAGE.test(image.type)) throw new GalleryError('bad-answer');
            return image;
        },
        /** The project data does not say which commit it is, so the commit is read before and after it. */
        project: async id => {
            checked(id);
            let commitId = await commitOf(id);
            for (let attempt = 0; attempt < READS; attempt += 1) {
                const json = (await read(`api/gallery/${id}/state`, { limit: maxProjectBytes, ms: PROJECT_MS })).bytes.toString('utf8');
                const after = await commitOf(id);
                if (after === commitId) {
                    const { name, state } = parse(json) ?? {};
                    if (typeof name !== 'string' || typeof state !== 'object' || state === null) throw new GalleryError('bad-answer');
                    return { name, commitId, state, json };
                }
                commitId = after;
            }
            throw new GalleryError('changed');
        },
    };
}
