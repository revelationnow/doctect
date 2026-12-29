// @vitest-environment node
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeCloud, testHosts } from 'rmapi-js/testing';
import { createSends } from '../../../companion/server/sends.js';
import { openStore } from '../../../companion/server/store.js';
import { TabletError, createTablet } from '../../../companion/server/tablet.js';

const PDF = Buffer.from('%PDF-1.4\nplanner\n%%EOF');
let dataDir, store, cloud, realTablet, tablet, gallery, sends;
const planner = (commitId = 'c1') => {
    const state = { variants: { v1: { id: 'v1', name: 'Move - Light' } } };
    return { name: 'Daylight', commitId, state, json: JSON.stringify({ name: 'Daylight', state }) };
};
const build = () => { sends = createSends({ store, gallery, tablet, maxPdfBytes: 1000, log: () => {} }); };
beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'companion-sends-'));
    store = openStore(dataDir);
    cloud = new FakeCloud();
    store.setSetting('token', cloud.deviceToken);
    realTablet = createTablet({ clientOptions: { ...testHosts(), fetch: cloud.fetch, connect: cloud.connect } });
    tablet = { ...realTablet };
    gallery = { calls: 0, now: planner(), project: async () => { gallery.calls += 1; return gallery.now; } };
    build();
});
afterEach(async () => { await sends.idle(); store.close(); rmSync(dataDir, { recursive: true, force: true }); });

const request = { galleryId: 'g1', commitId: 'c1', variantId: 'v1', folderId: null };
const start = (over = {}) => sends.start({ ...request, ...over });
const give = (id, bytes = PDF) => sends.receivePdf(id, Readable.from([bytes]), { pageCount: 3 });
const sendAll = async over => { const { id } = await start(over); await give(id); await sends.idle(); return store.getSend(id); };

describe('a send that goes well', () => {
    it('is recorded, uploaded once and its PDF removed', async () => {
        const { id } = await start();
        expect(store.getSend(id)).toMatchObject({ status: 'making', name: 'Daylight', commitId: 'c1', variantName: 'Move - Light' });
        expect((await give(id)).status).toBe('sending');
        await sends.idle();
        const send = store.getSend(id);
        expect(send).toMatchObject({ status: 'sent', error: null, pageCount: 3, pdfSha256: createHash('sha256').update(PDF).digest('hex') });
        expect(cloud.metadata(send.documentId).name).toBe('Daylight');
        expect(existsSync(store.pdfPath(id))).toBe(false);
        expect(store.readProject(id)).toBe(gallery.now.json);
    });

    it('uses the project the page already opened, not a newer one', async () => {
        const opened = await sends.open('g1');
        gallery.now = planner('c2');
        const { id } = await start({ commitId: opened.commitId });
        expect(store.getSend(id).commitId).toBe('c1');
        expect(gallery.calls).toBe(1);
    });

    it('refuses when the planner changed and the opened copy is gone', async () => {
        gallery.now = planner('c2');
        await expect(start()).rejects.toMatchObject({ code: 'changed' });
    });

    it('refuses a version the planner does not have', async () => {
        for (const variantId of ['v9', 'constructor', undefined]) {
            await expect(start({ variantId })).rejects.toMatchObject({ code: 'no-version' });
        }
    });

    it('asks before sending a planner that was sent before', async () => {
        const first = await sendAll();
        await expect(start()).rejects.toMatchObject({ code: 'already-sent', sends: [{ id: first.id }] });
        await sendAll({ allowDuplicate: true });
        expect(cloud.items()).toHaveLength(2);
    });

    it('needs a paired tablet', async () => {
        store.deleteSetting('token');
        await expect(start()).rejects.toMatchObject({ code: 'unpaired' });
    });
});

describe('receiving the PDF', () => {
    it('refuses one that is too big or not a PDF, keeps nothing, and lets the page try again', async () => {
        const { id } = await start();
        await expect(give(id, Buffer.concat([PDF, Buffer.alloc(2000)]))).rejects.toMatchObject({ code: 'too-big' });
        await expect(give(id, Buffer.from('hello world'))).rejects.toMatchObject({ code: 'not-pdf' });
        await expect(give(id, Buffer.alloc(0))).rejects.toMatchObject({ code: 'not-pdf' });
        expect(readdirSync(join(dataDir, 'pdfs'))).toEqual([]);
        expect((await give(id)).status).toBe('sending');
    });

    it('takes one PDF per send', async () => {
        const { id } = await start();
        const both = await Promise.allSettled([give(id), give(id)]);
        expect(both.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
        await expect(give(id)).rejects.toMatchObject({ code: 'wrong-state' });
        await expect(give('missing')).rejects.toMatchObject({ code: 'not-found' });
    });

    it('drops an upload the browser abandoned', async () => {
        const { id } = await start();
        const broken = new Readable({ read() { this.push(PDF); this.destroy(new Error('gone')); } });
        await expect(sends.receivePdf(id, broken, { pageCount: 1 })).rejects.toThrow();
        expect(readdirSync(join(dataDir, 'pdfs'))).toEqual([]);
        expect(store.getSend(id).status).toBe('making');
    });

    it('can be cancelled while the PDF is being made, and does not block another', async () => {
        const { id } = await start();
        sends.cancel(id);
        expect(store.getSend(id).status).toBe('cancelled');
        await expect(give(id)).rejects.toMatchObject({ code: 'wrong-state' });
        expect((await sendAll()).status).toBe('sent');
    });
});

describe('when the upload goes wrong', () => {
    it('keeps the PDF and sends it once on retry', async () => {
        cloud.setOffline(true);
        const send = await sendAll();
        expect(send).toMatchObject({ status: 'unsure', error: 'offline' });
        expect(existsSync(store.pdfPath(send.id))).toBe(true);
        cloud.setOffline(false);
        sends.retry(send.id);
        await sends.idle();
        expect(store.getSend(send.id).status).toBe('sent');
        expect(cloud.items()).toHaveLength(1);
    });

    it('says sent, not failed, when only the answer was lost', async () => {
        tablet.addPdf = async (...args) => { await realTablet.addPdf(...args); throw new TabletError('offline'); };
        const send = await sendAll();
        expect(send.status).toBe('sent');
        expect(cloud.item(send.documentId)).toBeDefined();
    });

    it('does not add a second copy when the first arrived unnoticed', async () => {
        tablet.addPdf = async (...args) => { await realTablet.addPdf(...args); cloud.setOffline(true); throw new TabletError('offline'); };
        const send = await sendAll();
        expect(send.status).toBe('unsure'); // It did arrive, so "failed" would be untrue.
        await expect(start()).rejects.toMatchObject({ code: 'already-sent', sends: [{ id: send.id }] });
        cloud.setOffline(false);
        sends.retry(send.id);
        await sends.idle();
        expect(store.getSend(send.id).status).toBe('sent');
        expect(cloud.items()).toHaveLength(1);
    });

    it('is unsure, and uploads nothing, when a retry cannot check', async () => {
        cloud.setOffline(true);
        const send = await sendAll();
        cloud.setOffline(false);
        tablet.findSend = async () => { throw new TabletError('rejected'); };
        sends.retry(send.id);
        await sends.idle();
        expect(store.getSend(send.id)).toMatchObject({ status: 'unsure', error: 'rejected' });
        expect(cloud.items()).toHaveLength(0);
        sends.retry(send.id, { force: true });
        await sends.idle();
        expect(store.getSend(send.id).status).toBe('sent');
    });

    it('says failed when it looked and the document is not there, or nothing can have been uploaded', async () => {
        tablet.addPdf = async () => { throw new TabletError('offline'); };
        expect(await sendAll()).toMatchObject({ status: 'failed', error: 'offline' });
        tablet.findSend = async () => { throw new TabletError('offline'); };
        tablet.addPdf = async () => { throw new TabletError('folder-gone'); };
        expect(await sendAll()).toMatchObject({ status: 'failed', error: 'folder-gone' });
    });

    it('forgets a refused token but keeps the PDF for after pairing again', async () => {
        cloud.revokeDevice(); cloud.expireAllSessions();
        const send = await sendAll();
        expect(send).toMatchObject({ status: 'failed', error: 'unpaired' });
        expect(store.getSetting('token')).toBeNull();
        expect(existsSync(store.pdfPath(send.id))).toBe(true);
    });

    it('does not forget a token that was replaced while the old one was being refused', async () => {
        tablet.addPdf = async () => { store.setSetting('token', 'new-token'); throw new TabletError('unpaired'); };
        await sendAll();
        expect(store.getSetting('token')).toBe('new-token');
    });

    it('can be dismissed, which removes the kept PDF', async () => {
        cloud.setOffline(true);
        const send = await sendAll();
        sends.cancel(send.id);
        expect(store.getSend(send.id).status).toBe('cancelled');
        expect(existsSync(store.pdfPath(send.id))).toBe(false);
        expect(() => sends.retry(send.id)).toThrow(expect.objectContaining({ code: 'wrong-state' }));
    });

    it('uploads one at a time, and one failure does not stop the next', async () => {
        let running = 0, most = 0, first = true;
        tablet.addPdf = async (...args) => {
            running += 1; most = Math.max(most, running);
            try {
                if (first) { first = false; throw new Error('surprise'); }
                return await realTablet.addPdf(...args);
            } finally { running -= 1; }
        };
        const ids = [(await start()).id, (await start()).id];
        await Promise.all(ids.map(id => give(id)));
        await sends.idle();
        expect(ids.map(id => store.getSend(id).status).sort()).toEqual(['failed', 'sent']);
        expect(most).toBe(1);
    });
});

it('settles sends the server was in the middle of when it stopped', async () => {
    const making = (await start()).id;
    const row = id => ({ ...store.getSend(making), id, status: 'sending' });
    for (const id of ['arrived', 'lost', 'unknown']) { store.createSend(row(id)); writeFileSync(store.pdfPath(id), PDF); }
    writeFileSync(`${store.pdfPath('half')}.partial`, 'x');
    await realTablet.addPdf(cloud.deviceToken, { sendId: 'arrived', name: 'x', bytes: PDF, folderId: null });
    tablet.findSend = async (token, id) => { if (id === 'unknown') throw new TabletError('offline'); return realTablet.findSend(token, id); };
    build();
    sends.recover();
    await sends.idle();
    expect(store.getSend(making).status).toBe('cancelled');
    expect(store.getSend('arrived').status).toBe('sent');
    expect(store.getSend('lost')).toMatchObject({ status: 'failed', error: 'interrupted' });
    expect(store.getSend('unknown')).toMatchObject({ status: 'unsure', error: 'interrupted' });
    expect(readdirSync(join(dataDir, 'pdfs')).sort()).toEqual(['lost.pdf', 'unknown.pdf']);
    expect(cloud.items()).toHaveLength(1);
});
