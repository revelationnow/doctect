// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FakeCloud, testHosts } from 'rmapi-js/testing';
import { createApp } from '../../../companion/server/app.js';
import { GalleryError } from '../../../companion/server/gallery.js';
import { openStore } from '../../../companion/server/store.js';
import { createTablet } from '../../../companion/server/tablet.js';

const PDF = Buffer.from('%PDF-1.4\nplanner\n%%EOF');
let dataDir, store, cloud, gallery, app, sends, cookie, logged, answers;
beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'companion-app-'));
    mkdirSync(join(dataDir, 'web'));
    writeFileSync(join(dataDir, 'web', 'index.html'), '<title>Companion</title>');
    store = openStore(join(dataDir, 'data'));
    cloud = new FakeCloud();
    logged = []; answers = [];
    const state = { variants: { v1: { name: 'Light' } } };
    gallery = {
        search: async query => ({ items: [], query }), facets: async () => ({ total: 1 }), detail: async id => ({ project: { id } }),
        thumbnail: async () => ({ type: 'image/png', bytes: Buffer.from('png') }),
        project: async () => ({ name: 'Daylight', commitId: 'c1', state, json: JSON.stringify({ name: 'Daylight', state }) }),
    };
    ({ app, sends } = createApp({
        store, gallery, tablet: createTablet({ clientOptions: { ...testHosts(), fetch: cloud.fetch, connect: cloud.connect } }),
        settings: { maxPdfBytes: 1000, secureCookie: false, webDir: join(dataDir, 'web') }, log: line => logged.push(line),
    }));
    const code = logged.join().match(/setup code: (\S+)/i)[1];
    cookie = (await request(app).post('/api/setup').set('X-Companion', '1').send({ setupCode: code, password: 'long enough password' })).headers['set-cookie'][0];
});
afterEach(async () => {
    await sends.idle();
    // Whatever a test did, the token never left the server.
    expect(answers.map(res => `${JSON.stringify(res.headers)}${res.text}`).join('') + logged.join('')).not.toContain(cloud.deviceToken);
    store.close(); rmSync(dataDir, { recursive: true, force: true });
});
const call = async (method, path, body) => {
    const pending = request(app)[method](path).set('Cookie', cookie).set('X-Companion', '1');
    const res = await (body === undefined ? pending : Buffer.isBuffer(body)
        ? pending.set('Content-Type', 'application/pdf').send(body) : pending.send(body));
    answers.push(res);
    return res;
};
const pair = () => call('post', '/api/tablet/pair', { code: 'abcdefgh' });
const startSend = () => call('post', '/api/sends', { galleryId: 'g1', commitId: 'c1', variantId: 'v1', folderId: null });

it('sends a planner from start to finish', async () => {
    expect((await call('get', '/api/tablet')).body).toEqual({ paired: false, model: null });
    expect((await pair()).status).toBe(200);
    expect((await call('put', '/api/tablet/model', { model: 'rm_pp_move' })).status).toBe(200);
    expect((await call('get', '/api/tablet')).body).toEqual({ paired: true, model: 'rm_pp_move' });
    expect((await call('get', '/api/tablet/folders')).body).toEqual({ folders: [] });
    const project = await call('get', '/api/gallery/g1/project');
    expect(project.headers['x-commit-id']).toBe('c1');
    expect(project.body.name).toBe('Daylight');
    const started = await startSend();
    expect(started.status).toBe(201);
    const { id } = started.body.send;
    expect(started.body.maxPdfBytes).toBe(1000);
    expect((await call('put', `/api/sends/${id}/pdf?pages=3`, PDF)).status).toBe(202);
    await sends.idle();
    expect((await call('get', `/api/sends/${id}`)).body.send).toMatchObject({ status: 'sent', pageCount: 3 });
    expect((await call('get', '/api/sends')).body.sends).toHaveLength(1);
    const again = await startSend();
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'already-sent', sends: [{ id }] });
});

it('keeps a failed PDF for download, retry and dismissal', async () => {
    await pair();
    const { id } = (await startSend()).body.send;
    cloud.setOffline(true);
    await call('put', `/api/sends/${id}/pdf?pages=3`, PDF);
    await sends.idle();
    const pdf = await call('get', `/api/sends/${id}/pdf`);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.headers['content-disposition']).toMatch(/^attachment; filename=/);
    expect(pdf.body.equals(PDF)).toBe(true);
    cloud.setOffline(false);
    expect((await call('post', `/api/sends/${id}/retry`, {})).status).toBe(202);
    await sends.idle();
    expect((await call('get', `/api/sends/${id}/pdf`)).status).toBe(404);
    expect((await call('post', `/api/sends/${id}/cancel`)).status).toBe(409);
});

it('forgets the tablet on request, or when it is refused', async () => {
    await pair();
    expect((await call('delete', '/api/tablet')).status).toBe(204);
    expect((await call('get', '/api/tablet')).body.paired).toBe(false);
    expect((await call('get', '/api/tablet/folders')).body.code).toBe('unpaired');
    await pair();
    cloud.revokeDevice(); cloud.expireAllSessions();
    expect((await call('get', '/api/tablet/folders')).body.code).toBe('unpaired');
    expect((await call('get', '/api/tablet')).body.paired).toBe(false);
});

it('answers with a reason the page can show', async () => {
    expect((await call('post', '/api/tablet/pair', { code: 'zz' }))).toMatchObject({ status: 400, body: { code: 'bad-code' } });
    expect((await call('put', '/api/tablet/model', { model: 'x'.repeat(200) })).status).toBe(400);
    expect((await startSend())).toMatchObject({ status: 409, body: { code: 'unpaired' } });
    await pair();
    expect((await call('post', '/api/sends', { galleryId: 'g1', commitId: 'c1', variantId: 'nope' }))).toMatchObject({ status: 400, body: { code: 'no-version' } });
    const { id } = (await startSend()).body.send;
    expect((await call('put', `/api/sends/${id}/pdf`, Buffer.from('hello')))).toMatchObject({ status: 400, body: { code: 'not-pdf' } });
    expect((await call('put', `/api/sends/${id}/pdf`, Buffer.concat([PDF, Buffer.alloc(2000)])))).toMatchObject({ status: 413, body: { code: 'too-big' } });
    expect((await call('get', '/api/sends/none')).status).toBe(404);
    expect((await call('get', '/api/sends/..%2f..%2fx/pdf')).status).toBe(404);
    gallery.detail = async () => { throw new GalleryError('unreachable'); };
    expect((await call('get', '/api/gallery/g1'))).toMatchObject({ status: 502, body: { code: 'unreachable' } });
    gallery.detail = async () => { throw new Error(`secret ${cloud.deviceToken}`); };
    expect((await call('get', '/api/gallery/g1'))).toMatchObject({ status: 500, body: { error: 'Something went wrong on the server.' } });
});

it('needs a sign-in for everything but the page and the sign-in itself', async () => {
    const routes = [
        ['get', '/api/gallery'], ['get', '/api/gallery/facets'], ['get', '/api/gallery/g1'], ['get', '/api/gallery/g1/project'],
        ['get', '/api/thumbnails/t1'], ['get', '/api/tablet'], ['post', '/api/tablet/pair'], ['put', '/api/tablet/model'],
        ['delete', '/api/tablet'], ['get', '/api/tablet/folders'], ['get', '/api/sends'], ['post', '/api/sends'], ['get', '/api/sends/x'],
        ['put', '/api/sends/x/pdf'], ['get', '/api/sends/x/pdf'], ['post', '/api/sends/x/retry'], ['post', '/api/sends/x/cancel'], ['get', '/api/nothing'],
    ];
    for (const [method, path] of routes) {
        expect([path, (await request(app)[method](path).set('X-Companion', '1')).status]).toEqual([path, 401]);
    }
    expect((await request(app).get('/')).text).toContain('Companion');
});

it('lets the page load only its own scripts, and fonts from where the PDF code gets them', async () => {
    const { headers } = await request(app).get('/');
    const policy = Object.fromEntries(headers['content-security-policy'].split('; ').map(rule => [rule.split(' ')[0], rule.split(' ').slice(1)]));
    expect(policy['script-src']).toEqual(["'self'"]);
    expect(policy['frame-ancestors']).toEqual(["'none'"]);
    const source = readFileSync(join(import.meta.dirname, '../../../services/pdfService.ts'), 'utf8');
    const table = source.slice(source.indexOf('const FONT_URLS'), source.indexOf('\n};', source.indexOf('const FONT_URLS')));
    const hosts = [...new Set([...table.matchAll(/https:\/\/[^/'"]+/g)].map(match => match[0]))];
    expect(hosts.length).toBeGreaterThan(0);
    expect(policy['connect-src']).toEqual(expect.arrayContaining(["'self'", ...hosts]));
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect((await call('get', '/api/tablet')).headers['cache-control']).toBe('no-store');
});

it.each([undefined, 'not a url', 'file:///etc/passwd'])('does not start with GALLERY_URL %s', url => {
    const env = { PATH: process.env.PATH, DATA_DIR: join(dataDir, 'unused'), ...(url && { GALLERY_URL: url }) };
    const run = spawnSync(process.execPath, [join(import.meta.dirname, '../../../companion/server/index.js')], { env, timeout: 10_000, encoding: 'utf8' });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/GALLERY_URL/);
});
