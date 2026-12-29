// The only code that talks to reMarkable. A reMarkable token opens the whole account and cannot be
// narrowed, so this module is the limit: it can pair, read the list and add a document, nothing else.
// tests/unit/companion/tablet.test.js fails if another call is added.
import {
    Client, ConnectCodeError, DeviceToken, ParentInTrashError, ParentNotFoundError, ResponseError, RmapiError,
    TokenError, UnauthorizedError,
} from 'rmapi-js';

/** The mark a document carries so that a send whose answer was lost can be recognised. */
const SEND_KEY = 'companionSend';
const MAX_NAME = 120;

const MESSAGES = {
    'bad-code': 'reMarkable did not accept that code. Codes work once and expire quickly, so get a new one.',
    unpaired: 'reMarkable no longer accepts this server. Pair it again.',
    offline: 'reMarkable could not be reached. Try again in a few minutes.',
    'folder-gone': 'That folder is no longer on the tablet.',
    rejected: 'reMarkable did not accept the request. Its cloud may have changed.',
    'not-pdf': 'That file is not a PDF.',
};

/** Carries no cause: a library error can hold what was sent, the token included. */
export class TabletError extends Error {
    constructor(code) {
        super(MESSAGES[code]);
        this.name = 'TabletError';
        this.code = code;
    }
}

const codeFor = (error, pairing) => {
    if (error instanceof TabletError) return error.code;
    if (error instanceof ConnectCodeError) return 'bad-code';
    if (error instanceof RmapiError && error.transient) return 'offline';
    if (pairing && error instanceof ResponseError && error.status >= 400 && error.status < 500) return 'bad-code';
    if (error instanceof UnauthorizedError || error instanceof TokenError) return 'unpaired';
    if (error instanceof ParentNotFoundError || error instanceof ParentInTrashError) return 'folder-gone';
    return 'rejected';
};

const guarded = async (work, pairing = false) => {
    try { return await work(); } catch (error) { throw new TabletError(codeFor(error, pairing)); }
};

/** One line, no control characters, never empty, at most 120 characters. */
export const documentName = name => {
    const line = String(name ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim();
    return [...line].slice(0, MAX_NAME).join('').trim() || 'Untitled planner';
};

/** Folders outside the trash, by id, each with its path. */
const readFolders = listing => {
    const all = new Map();
    for (const { item, metadata } of listing.items) {
        if (item.kind === 'folder' && !metadata.deleted) all.set(item.id, { item, name: metadata.name, parent: metadata.parent });
    }
    const found = new Map();
    for (const [id, folder] of all) {
        const names = [], seen = new Set();
        let at = id;
        while (at && all.has(at) && !seen.has(at)) {
            seen.add(at);
            names.unshift(all.get(at).name);
            at = all.get(at).parent;
        }
        if (!at) found.set(id, { item: folder.item, path: names.join(' / ') }); // Ended at My files, not the trash or a gap.
    }
    return found;
};

export function createTablet({ clientOptions = {} } = {}) {
    const connect = token => new Client(DeviceToken.parse(token), clientOptions);

    return {
        /** Exchanges a one-time code for a token. The caller keeps it secret. */
        pair: code => guarded(async () => {
            const device = await DeviceToken.register(String(code ?? '').trim(), { ...clientOptions, description: 'desktop-linux' });
            return device.toString();
        }, true),

        listFolders: token => guarded(async () => {
            const client = connect(token);
            return [...readFolders(await client.listItems())]
                .map(([id, { path }]) => ({ id, path }))
                .sort((a, b) => a.path.localeCompare(b.path));
        }),

        addPdf: (token, { sendId, name, bytes, folderId }) => guarded(async () => {
            if (Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') throw new TabletError('not-pdf');
            const client = connect(token);
            let destination = 'root';
            if (folderId) {
                destination = readFolders(await client.listItems()).get(folderId)?.item;
                if (!destination) throw new TabletError('folder-gone');
            }
            const document = await client.createDocument(documentName(name), { kind: 'pdf', body: bytes }, destination,
                { extraMetadata: { [SEND_KEY]: sendId } });
            return { documentId: document.id };
        }),

        /** The document a send added, or null. Fails when it cannot be sure, so a retry never guesses. */
        findSend: (token, sendId) => guarded(async () => {
            const client = connect(token);
            const listing = await client.listItemsWithContent();
            for (const { item, content } of listing.items) {
                if (item.kind === 'document' && content?.extraMetadata()[SEND_KEY] === sendId) return item.id;
            }
            if (listing.unreadable().length > 0) throw new TabletError('rejected');
            return null;
        }),
    };
}
