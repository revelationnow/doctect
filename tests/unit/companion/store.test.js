// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStore } from '../../../companion/server/store.js';

let base, dataDir, store;
beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'companion-store-'));
    dataDir = join(base, 'data');
    store = openStore(dataDir);
});
afterEach(() => { store.close(); rmSync(base, { recursive: true, force: true }); });

const row = (id, over = {}) => ({
    id, galleryId: 'g1', name: 'Daylight', commitId: 'c1', variantId: 'v1', variantName: 'Move - Light',
    folderId: null, status: 'making', createdAt: 1000, ...over,
});

it('keeps its files private to the user it runs as', () => {
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, 'companion.db')).mode & 0o777).toBe(0o600);
});

it('keeps settings across a restart until they are deleted', () => {
    store.setSetting('model', 'rm_pp');
    store.setSetting('model', 'rm_pp_move');
    store.close();
    store = openStore(dataDir);
    expect(store.getSetting('model')).toBe('rm_pp_move');
    store.deleteSetting('model');
    expect(store.getSetting('model')).toBeNull();
});

it('stores a send and changes only the fields named', () => {
    store.createSend(row('s1'));
    store.updateSend('s1', { status: 'sent', documentId: 'd1', sentAt: 2000 });
    expect(store.getSend('s1')).toEqual({
        ...row('s1'), status: 'sent', documentId: 'd1', sentAt: 2000, error: null, pdfSha256: null, pageCount: null,
    });
    expect(store.getSend('missing')).toBeNull();
    expect(() => store.updateSend('s1', { 'status = 1; --': 'x' })).toThrow();
});

it('lists sends newest first and finds finished sends of a planner', () => {
    store.createSend(row('old', { status: 'sent' }));
    store.createSend(row('new', { createdAt: 3000, status: 'failed' }));
    store.createSend(row('other', { createdAt: 2000, galleryId: 'g2', status: 'sent' }));
    expect(store.listSends().map(send => send.id)).toEqual(['new', 'other', 'old']);
    expect(store.findSent('g1').map(send => send.id)).toEqual(['old']);
});

it('keeps the exact project text of a send, compressed', () => {
    const text = JSON.stringify({ name: 'é 📅', filler: 'a'.repeat(50_000) });
    store.writeProject('s1', text);
    expect(store.readProject('s1')).toBe(text);
    expect(statSync(join(dataDir, 'projects', 's1.json.gz')).size).toBeLessThan(2000);
});

it('gives each send a PDF path and deletes the file on request', () => {
    writeFileSync(store.pdfPath('s1'), 'x');
    store.deletePdf('s1');
    expect(existsSync(store.pdfPath('s1'))).toBe(false);
    store.deletePdf('s1');
    expect(() => store.pdfPath('../escape')).toThrow();
});

it('keeps the token in the database only', () => {
    store.setSetting('token', 'secret-token');
    expect(readFileSync(join(dataDir, 'companion.db')).length).toBeGreaterThan(0);
    expect(existsSync(join(dataDir, 'token'))).toBe(false);
});

it('leaves no trace of a deleted setting on disk', () => {
    const onDisk = () => readdirSync(dataDir).filter(name => name.startsWith('companion.db')).map(name => readFileSync(join(dataDir, name)).toString('latin1')).join('');
    store.setSetting('token', 'a-very-secret-token');
    expect(onDisk()).toContain('a-very-secret-token');
    store.deleteSetting('token');
    expect(onDisk()).not.toContain('a-very-secret-token');
});
