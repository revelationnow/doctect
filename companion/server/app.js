import { existsSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { createAuth } from './auth.js';
import { createSends, SendError } from './sends.js';
import { GalleryError } from './gallery.js';
import { TabletError } from './tablet.js';

/** Where the app's PDF code loads its fonts from (FONT_URLS in services/pdfService.ts). */
const FONT_HOSTS = ['https://raw.githubusercontent.com', 'https://cdn.jsdelivr.net'];
const POLICY = [
    "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
    `connect-src 'self' ${FONT_HOSTS.join(' ')}`, "font-src 'self' data:", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

const STATUS = {
    'not-found': 404, 'too-big': 413, unreachable: 502, offline: 502, 'bad-answer': 502, rejected: 502,
    'wrong-state': 409, 'already-sent': 409, unpaired: 409, changed: 409, 'folder-gone': 409,
};

export function createApp({ store, gallery, tablet, settings, log }) {
    const auth = createAuth({ store, log, secureCookie: settings.secureCookie });
    const sends = createSends({ store, gallery, tablet, maxPdfBytes: settings.maxPdfBytes, log });
    const app = express();
    app.disable('x-powered-by');
    app.use((req, res, next) => {
        res.set({ 'Content-Security-Policy': POLICY, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
        if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
        next();
    });
    app.use(auth.router);
    app.use('/api', auth.requireSignIn);
    const json = express.json({ limit: '10kb' });

    app.get('/api/gallery', async (req, res) => { res.json(await gallery.search(req.query)); });
    app.get('/api/gallery/facets', async (req, res) => { res.json(await gallery.facets()); });
    app.get('/api/gallery/:id', async (req, res) => { res.json(await gallery.detail(req.params.id)); });
    app.get('/api/gallery/:id/project', async (req, res) => {
        const project = await sends.open(req.params.id);
        res.set('X-Commit-Id', encodeURIComponent(project.commitId)).type('json').send(project.json);
    });
    app.get('/api/thumbnails/:id', async (req, res) => {
        const { type, bytes } = await gallery.thumbnail(req.params.id);
        res.set('Cache-Control', 'private, max-age=86400').type(type).send(bytes);
    });

    app.get('/api/tablet', (req, res) => { res.json({ paired: store.getSetting('token') !== null, model: store.getSetting('model') }); });
    app.post('/api/tablet/pair', json, async (req, res) => {
        store.setSetting('token', await tablet.pair(req.body?.code));
        res.json({ paired: true });
    });
    app.put('/api/tablet/model', json, (req, res) => {
        const model = req.body?.model;
        if (typeof model !== 'string' || !/^[a-z0-9_]{1,40}$/.test(model)) return res.status(400).json({ error: 'Choose a tablet from the list.' });
        store.setSetting('model', model);
        return res.json({ model });
    });
    app.delete('/api/tablet', (req, res) => { store.deleteSetting('token'); res.status(204).end(); });
    app.get('/api/tablet/folders', async (req, res) => {
        const token = store.getSetting('token');
        if (!token) throw new SendError('unpaired');
        try {
            res.json({ folders: await tablet.listFolders(token) });
        } catch (error) {
            if (error.code === 'unpaired' && store.getSetting('token') === token) store.deleteSetting('token');
            throw error;
        }
    });

    const found = id => {
        const send = store.getSend(id);
        if (!send) throw new SendError('not-found');
        return send;
    };
    app.get('/api/sends', (req, res) => { res.json({ sends: store.listSends() }); });
    app.post('/api/sends', json, async (req, res) => { 
        // The page checks the size itself: refusing a large upload part way looks like a lost connection.
        res.status(201).json({ send: await sends.start(req.body ?? {}), maxPdfBytes: settings.maxPdfBytes });
    });
    app.get('/api/sends/:id', (req, res) => { res.json({ send: found(req.params.id) }); });
    app.put('/api/sends/:id/pdf', async (req, res) => {
        const pages = Number(req.query.pages);
        const send = await sends.receivePdf(req.params.id, req, { pageCount: Number.isInteger(pages) && pages > 0 ? pages : null });
        res.status(202).json({ send });
    });
    app.get('/api/sends/:id/pdf', (req, res) => {
        const send = found(req.params.id);
        if (!existsSync(store.pdfPath(send.id))) throw new SendError('not-found');
        res.download(store.pdfPath(send.id), `${send.name.replace(/[^\p{L}\p{N} _.-]+/gu, '_')}.pdf`);
    });
    app.post('/api/sends/:id/retry', json, (req, res) => { res.status(202).json({ send: sends.retry(req.params.id, { force: req.body?.force === true }) }); });
    app.post('/api/sends/:id/cancel', (req, res) => { res.json({ send: sends.cancel(req.params.id) }); });
    app.use('/api', (req, res) => { res.status(404).json({ error: 'There is nothing here.' }); });

    app.use(express.static(settings.webDir));
    app.get('/{*path}', (req, res) => { res.sendFile(join(settings.webDir, 'index.html')); });

    app.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        if (error instanceof SendError || error instanceof GalleryError || error instanceof TabletError) {
            return res.status(STATUS[error.code] ?? 400).json({ error: error.message, code: error.code, ...(error.sends && { sends: error.sends }) });
        }
        if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: 'That request could not be read.' });
        log(`Unexpected ${error?.name ?? 'error'} at ${req.method} ${req.path}`);
        return res.status(500).json({ error: 'Something went wrong on the server.' });
    });
    return { app, sends };
}
