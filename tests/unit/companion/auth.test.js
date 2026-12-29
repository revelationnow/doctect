// @vitest-environment node
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createAuth } from '../../../companion/server/auth.js';
import { openStore } from '../../../companion/server/store.js';

const PASSWORD = 'correct horse battery';
let dataDir, store, logged, app;
const start = (options = {}) => {
    logged = [];
    const auth = createAuth({ store, log: line => logged.push(line), secureCookie: false, ...options });
    app = express();
    app.use(auth.router);
    app.get('/api/private', auth.requireSignIn, (req, res) => res.json({ ok: true }));
    app.post('/api/private', auth.requireSignIn, (req, res) => res.json({ ok: true }));
};
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'companion-auth-')); store = openStore(dataDir); start(); });
afterEach(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });

const post = (path, body = {}) => request(app).post(path).set('X-Companion', '1').send(body);
const setupCode = () => logged.join('\n').match(/setup code: (\S+)/i)?.[1];
const setUp = async () => (await post('/api/setup', { setupCode: setupCode(), password: PASSWORD }).expect(200)).headers['set-cookie'][0];

it('can only be set up with the code from the log, and only once', async () => {
    expect((await request(app).get('/api/session')).body).toEqual({ needsSetup: true, signedIn: false });
    await post('/api/setup', { setupCode: 'wrong', password: PASSWORD }).expect(403);
    await post('/api/setup', { setupCode: setupCode(), password: 'short' }).expect(400);
    const code = setupCode(), cookie = await setUp();
    await post('/api/setup', { setupCode: code, password: PASSWORD }).expect(409);
    expect((await request(app).get('/api/session').set('Cookie', cookie)).body).toEqual({ needsSetup: false, signedIn: true });
});

it('does not log a setup code once a password exists', async () => {
    await setUp();
    start();
    expect(setupCode()).toBeUndefined();
});

it('signs in with the password only, and slows guessing', async () => {
    await setUp();
    const good = await post('/api/login', { password: PASSWORD }).expect(200);
    await request(app).get('/api/private').set('Cookie', good.headers['set-cookie'][0]).expect(200);
    for (let i = 0; i < 5; i += 1) await post('/api/login', { password: 'wrong wrong' }).expect(401);
    await post('/api/login', { password: 'wrong wrong' }).expect(429);
});

it('refuses odd input without failing', async () => {
    await setUp();
    await post('/api/login', { password: { a: 1 } }).expect(401);
    await post('/api/login', { password: 'x'.repeat(5000) }).expect(401);
    await request(app).get('/api/private').set('Cookie', 'companion=%zz').expect(401);
    await request(app).get('/api/private').expect(401);
});

it('sets a cookie scripts and other sites cannot use', async () => {
    const cookie = await setUp();
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).not.toMatch(/Secure/);
    start({ secureCookie: true });
    expect((await post('/api/login', { password: PASSWORD })).headers['set-cookie'][0]).toMatch(/Secure/);
});

it('refuses a change that did not come from the page', async () => {
    const cookie = await setUp();
    await request(app).post('/api/private').set('Cookie', cookie).expect(403);
    await request(app).post('/api/login').send({ password: PASSWORD }).expect(403);
    await request(app).post('/api/private').set('Cookie', cookie).set('X-Companion', '1').expect(200);
});

it('keeps a session across a restart and ends it on sign out', async () => {
    const cookie = await setUp();
    store.close();
    store = openStore(dataDir);
    start();
    await request(app).get('/api/private').set('Cookie', cookie).expect(200);
    await post('/api/logout').set('Cookie', cookie).expect(204);
    await request(app).get('/api/private').set('Cookie', cookie).expect(401);
});

it('ends a session after 30 days', async () => {
    let now = Date.now();
    start({ now: () => now });
    const cookie = await setUp();
    now += 29 * 86_400_000;
    await request(app).get('/api/private').set('Cookie', cookie).expect(200);
    now += 2 * 86_400_000;
    await request(app).get('/api/private').set('Cookie', cookie).expect(401);
});

it('stores neither the password nor the session itself', async () => {
    const cookie = await setUp();
    const session = cookie.match(/companion=([^;]+)/)[1];
    const files = readdirSync(dataDir).filter(name => name.startsWith('companion.db')).map(name => readFileSync(join(dataDir, name)));
    expect(files.some(file => file.includes(PASSWORD) || file.includes(session))).toBe(false);
});
