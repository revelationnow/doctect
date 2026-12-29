// A real companion server for the browser test, with a stand-in for reMarkable's cloud.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeCloud, testHosts } from 'rmapi-js/testing';
import { createApp } from '../../companion/server/app.js';
import { createGallery } from '../../companion/server/gallery.js';
import { openStore } from '../../companion/server/store.js';
import { createTablet } from '../../companion/server/tablet.js';

export async function startCompanion(galleryUrl) {
    const folder = mkdtempSync(join(tmpdir(), 'companion-e2e-')), webDir = join(folder, 'web'), lines = [];
    execFileSync('npx', ['vite', 'build', '-c', 'companion/vite.config.ts', '--outDir', webDir], { stdio: 'pipe' });
    const store = openStore(join(folder, 'data')), cloud = new FakeCloud();
    const { app, sends } = createApp({
        store, gallery: createGallery({ baseUrl: galleryUrl, maxProjectBytes: 10_000_000 }),
        tablet: createTablet({ clientOptions: { ...testHosts(), fetch: cloud.fetch, connect: cloud.connect } }),
        settings: { maxPdfBytes: 20_000_000, secureCookie: false, webDir }, log: line => lines.push(line),
    });
    const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)); });
    return {
        origin: `http://127.0.0.1:${server.address().port}`, cloud,
        setupCode: () => lines.join('\n').match(/setup code: (\S+)/i)[1],
        stop: async () => {
            server.closeAllConnections(); server.close();
            await sends.idle(); store.close();
            rmSync(folder, { recursive: true, force: true });
        },
    };
}
