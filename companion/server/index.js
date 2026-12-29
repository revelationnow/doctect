import { join } from 'node:path';
import { createApp } from './app.js';
import { createGallery } from './gallery.js';
import { openStore } from './store.js';
import { createTablet } from './tablet.js';

const stop = message => { console.error(message); process.exit(1); };
const megabytes = (name, fallback) => {
    const value = Number(process.env[name] ?? fallback);
    if (!(value > 0)) stop(`${name} must be a number of megabytes.`);
    return value * 1_000_000;
};

const { GALLERY_URL = '', PORT = '8080', DATA_DIR = '/data', SECURE_COOKIE } = process.env;
if (!URL.canParse(GALLERY_URL) || !['http:', 'https:'].includes(new URL(GALLERY_URL).protocol)) {
    stop('Set GALLERY_URL to the address of the PDF Architect site whose gallery you want, for example https://example.com');
}

const { app, sends } = createApp({
    store: openStore(DATA_DIR),
    gallery: createGallery({ baseUrl: GALLERY_URL, maxProjectBytes: megabytes('MAX_PROJECT_MB', 100) }),
    tablet: createTablet(),
    settings: { maxPdfBytes: megabytes('MAX_PDF_MB', 200), secureCookie: SECURE_COOKIE === '1', webDir: join(import.meta.dirname, '../dist') },
    log: line => console.log(line),
});
sends.recover();
const server = app.listen(Number(PORT), error => (error ? stop(`Could not listen on port ${PORT}: ${error.message}`) : console.log(`Companion is ready on port ${PORT}`)));
// An upload in progress is picked up by recover() at the next start.
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); process.exit(0); });
