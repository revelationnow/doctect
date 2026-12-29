// The life of one send: making (the page makes the PDF), sending, then sent, failed or unsure.
// A failed upload may still have arrived, so nothing is uploaded twice without looking for the first.
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { TabletError } from './tablet.js';

/** The upload was refused as a whole: nothing can have reached the tablet. */
const NEVER_ARRIVED = ['unpaired', 'folder-gone', 'not-pdf'];

const KEEP_OPENED_MS = 15 * 60_000;

const MESSAGES = {
    'not-found': 'There is no such send.',
    'wrong-state': 'That is no longer possible for this send.',
    'no-version': 'That planner has no such version.',
    changed: 'That planner was updated since you opened it. Open it again.',
    'already-sent': 'This planner was sent before.',
    unpaired: 'Pair your reMarkable first.',
    'too-big': 'That PDF is larger than this server accepts.',
    'not-pdf': 'That file is not a PDF.',
};

export class SendError extends Error {
    constructor(code, extra = {}) {
        super(MESSAGES[code]);
        this.name = 'SendError';
        this.code = code;
        Object.assign(this, extra);
    }
}

export function createSends({ store, gallery, tablet, maxPdfBytes, log, now = Date.now }) {
    let opened = null; // The project the page opened last, so that a send uses exactly what the page has.
    let queue = Promise.resolve();
    const receiving = new Set();

    const get = id => {
        const send = store.getSend(id);
        if (!send) throw new SendError('not-found');
        return send;
    };
    const open = async galleryId => {
        const { name, commitId, state, json } = await gallery.project(galleryId);
        opened = { galleryId, name, commitId, json, at: now(), variants: new Map(Object.entries(state.variants ?? {}).map(([id, variant]) => [id, String(variant?.name ?? id)])) };
        return opened;
    };

    const finish = (id, documentId) => {
        store.updateSend(id, { status: 'sent', error: null, documentId, sentAt: now() });
        store.deletePdf(id);
    };
    const codeOf = error => {
        if (error instanceof TabletError) return error.code;
        log(`Unexpected ${error?.name ?? 'error'} while sending.`); // Not its text, which could hold the token.
        return 'rejected';
    };
    const fail = (id, status, error, token) => {
        const code = codeOf(error);
        if (code === 'unpaired' && store.getSetting('token') === token) store.deleteSetting('token');
        store.updateSend(id, { status, error: code });
    };

    const upload = async (id, { check, force }) => {
        const token = store.getSetting('token'), send = get(id);
        if (!token) return store.updateSend(id, { status: 'failed', error: 'unpaired' });
        if (check) {
            try {
                const documentId = await tablet.findSend(token, id);
                if (documentId) return finish(id, documentId);
            } catch (error) {
                if (codeOf(error) === 'unpaired') return fail(id, 'failed', error, token);
                if (!force) return fail(id, 'unsure', error, token);
            }
        }
        const bytes = await readFile(store.pdfPath(id));
        try {
            const { documentId } = await tablet.addPdf(token, { sendId: id, name: send.name, bytes, folderId: send.folderId });
            return finish(id, documentId);
        } catch (error) {
            if (NEVER_ARRIVED.includes(error?.code)) return fail(id, 'failed', error, token);
            try {
                const documentId = await tablet.findSend(token, id); // Only the answer may have been lost.
                return documentId ? finish(id, documentId) : fail(id, 'failed', error, token);
            } catch {
                return fail(id, 'unsure', error, token);
            }
        }
    };
    const enqueue = (id, work) => {
        queue = queue.then(work).catch(error => {
            log(`Send ${id} stopped: ${error?.name ?? 'error'}.`);
            store.updateSend(id, { status: 'failed', error: 'rejected' });
        });
    };

    return {
        open,

        start: async ({ galleryId, commitId, variantId, folderId, allowDuplicate }) => {
            if (!store.getSetting('token')) throw new SendError('unpaired');
            const before = store.findSent(String(galleryId));
            if (before.length > 0 && !allowDuplicate) throw new SendError('already-sent', { sends: before });
            const kept = opened?.galleryId === galleryId && opened.commitId === commitId && now() - opened.at < KEEP_OPENED_MS;
            const project = kept ? opened : await open(galleryId);
            if (project.commitId !== commitId) throw new SendError('changed');
            if (!project.variants.has(variantId)) throw new SendError('no-version');
            const id = randomUUID();
            store.writeProject(id, project.json);
            store.createSend({
                id, galleryId, name: project.name, commitId, variantId, variantName: project.variants.get(variantId),
                folderId: folderId || null, status: 'making', createdAt: now(),
            });
            return get(id);
        },

        receivePdf: async (id, stream, { pageCount }) => {
            if (get(id).status !== 'making' || receiving.has(id)) throw new SendError('wrong-state');
            receiving.add(id);
            const path = store.pdfPath(id), partial = `${path}.partial`, hash = createHash('sha256');
            let size = 0, head = Buffer.alloc(0);
            const check = new Transform({
                transform(chunk, encoding, done) {
                    size += chunk.length;
                    if (head.length < 5) head = Buffer.concat([head, chunk]).subarray(0, 5);
                    hash.update(chunk);
                    done(size > maxPdfBytes ? new SendError('too-big') : null, chunk);
                },
            });
            try {
                await pipeline(stream, check, createWriteStream(partial, { mode: 0o600 }));
                if (head.toString('latin1') !== '%PDF-') throw new SendError('not-pdf');
                if (get(id).status !== 'making') throw new SendError('wrong-state'); // Cancelled meanwhile.
                renameSync(partial, path);
                store.updateSend(id, { status: 'sending', pdfSha256: hash.digest('hex'), pageCount });
            } finally {
                rmSync(partial, { force: true });
                receiving.delete(id);
            }
            enqueue(id, () => upload(id, { check: false }));
            return get(id);
        },

        retry: (id, { force = false } = {}) => {
            if (!['failed', 'unsure'].includes(get(id).status) || !existsSync(store.pdfPath(id))) throw new SendError('wrong-state');
            store.updateSend(id, { status: 'sending', error: null });
            enqueue(id, () => upload(id, { check: true, force }));
            return get(id);
        },

        cancel: id => {
            if (!['making', 'failed', 'unsure'].includes(get(id).status)) throw new SendError('wrong-state');
            store.updateSend(id, { status: 'cancelled' });
            store.deletePdf(id);
            return get(id);
        },

        /** Settles what a stopped server left behind. Uploads nothing: the user decides whether to try again. */
        recover: () => {
            const folder = dirname(store.pdfPath('x'));
            for (const name of readdirSync(folder)) if (name.endsWith('.partial')) rmSync(join(folder, name), { force: true });
            for (const { id, status } of store.listSends()) {
                if (status === 'making') store.updateSend(id, { status: 'cancelled' });
                if (status === 'sending') {
                    enqueue(id, async () => {
                        const token = store.getSetting('token');
                        try {
                            const documentId = token && await tablet.findSend(token, id);
                            if (documentId) finish(id, documentId);
                            else store.updateSend(id, { status: 'failed', error: 'interrupted' });
                        } catch {
                            store.updateSend(id, { status: 'unsure', error: 'interrupted' });
                        }
                    });
                }
            }
        },

        /** Resolves when no upload is running. */
        idle: async () => { let seen; do { seen = queue; await seen; } while (seen !== queue); },
    };
}
