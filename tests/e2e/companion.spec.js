import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { signUpAndVerify } from './helpers.js';
import { startCompanion } from './companion-server.mjs';

// The whole path from the gallery to the tablet: real gallery, real companion server and page.
// Only reMarkable's cloud is a stand-in.

const API_BASE = process.env.E2E_API_BASE || 'http://localhost:3001';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const FONT = readFileSync('node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf');
const run = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const NAME = `Companion Planner ${run}`;

const text = (id, value, y, more = {}) => ({
    id, type: 'text', layerId: 'base', x: 20, y, w: 200, h: 24, rotation: 0, fill: '', stroke: '', strokeWidth: 0, opacity: 1,
    text: value, autoWidth: false, fontSize: 14, fontFamily: 'helvetica', fontWeight: 'normal', fontStyle: 'normal', textColor: '#000000',
    textOverflow: 'clip', textWrap: true, textPadding: { top: 0, right: 0, bottom: 0, left: 0 }, ...more,
});
const variant = (id, name, width, height) => {
    const template = (key, elements) => ({ id: key, name: key, width, height, layers: [{ id: 'base', name: 'Base', order: 0, visible: true, locked: false }], elements });
    return { id, name, templates: {
        year: template('year', [text('t', `${name} {{title}}`, 20), text('l', 'First day', 60, { linkTarget: 'child_index', linkValue: '0' })]),
        day: template('day', [text('t', '{{title}}', 20), text('l', 'Up', 60, { linkTarget: 'parent' })]),
    } };
};
const day = n => ({ id: `d${n}`, parentId: 'root', type: 'day', title: `Day ${n}`, data: {}, children: [] });
const STATE = {
    schemaVersion: 12, rootId: 'root', activeVariantId: 'pro',
    nodes: { root: { id: 'root', parentId: null, type: 'year', title: 'Year', data: {}, children: ['d1', 'd2', 'd3'] }, d1: day(1), d2: day(2), d3: day(3) },
    variants: { pro: variant('pro', 'Paper Pro', 509, 679), move: variant('move', 'Paper Pro Move', 260, 463) },
};

/** What a reader gets from each page: its size, its words and where its links go. */
const readPages = (page, base64) => page.evaluate(async data => {
    const { openPdf } = await import('/services/deviceExport/pdfRuntime.ts');
    const pdf = await openPdf(Uint8Array.from(atob(data), letter => letter.charCodeAt(0)).buffer), pages = [];
    for (let number = 1; ; number += 1) {
        const sheet = await pdf.getPage(number).catch(() => null); // No such page: that was the last one.
        if (!sheet) break;
        pages.push({
            view: sheet.view, ref: sheet.ref.num, words: (await sheet.getTextContent()).items.map(item => [item.str, item.transform]),
            links: (await sheet.getAnnotations()).map(link => [link.rect, link.dest[0].num]),
        });
    }
    return pages.map(({ ref, ...item }) => ({ ...item, links: item.links.map(([rect, target]) => [rect, pages.findIndex(other => other.ref === target)]) }));
}, base64);

let companion, contexts;
test.beforeAll(async () => { test.setTimeout(90_000); companion = await startCompanion(API_BASE); });
test.afterAll(async () => { await companion?.stop(); });
test.beforeEach(() => { contexts = []; });
test.afterEach(async () => { await Promise.all(contexts.map(context => context.close())); });

test('a planner goes from the gallery to the tablet', async ({ page, browser, browserName }) => {
    test.skip(browserName !== 'chromium', 'one browser is enough for this path');
    test.setTimeout(90_000);
    const { cloud } = companion;
    cloud.seeding().folder('aaaaaaaa-0000-4000-8000-000000000001', 'Planners').pdf('aaaaaaaa-0000-4000-8000-000000000002', 'My notes', Buffer.from('%PDF-1.4 mine')).put();
    const files = () => Object.fromEntries(cloud.items().flatMap(item => cloud.fileNames(item.id).map(name => [name, Buffer.from(cloud.file(item.id, name)).toString('base64')])));
    const before = files();

    // Fonts normally come from the internet. Serving them here keeps the test the same everywhere;
    // the page's security policy still decides whether the request is allowed at all.
    const serveFonts = target => target.route(/cdn\.jsdelivr\.net|raw\.githubusercontent\.com/, route => route.fulfill({ body: FONT, contentType: 'font/ttf', headers: { 'access-control-allow-origin': '*' } }));
    await serveFonts(page);

    await signUpAndVerify(page, { name: 'Maker', username: `mk${run}`.slice(0, 20), email: `companion-${run}@test.dev` });
    const created = await page.request.post(`${API_BASE}/api/projects`, { data: { name: NAME, state: STATE } });
    expect(created.ok(), await created.text()).toBeTruthy();
    const { project } = await created.json();
    const published = await page.request.post(`${API_BASE}/api/projects/${project.id}/publish`, {
        headers: { 'If-Match': `"${project.headCommitId}"` }, data: { description: 'For the tablet', tags: [], thumbnails: [PNG], previewNodeIds: ['root'] },
    });
    expect(published.ok(), await published.text()).toBeTruthy();

    const context = await browser.newContext();
    contexts.push(context);
    const own = await context.newPage(), blocked = [];
    await serveFonts(own);
    own.on('console', message => { if (/Content Security Policy|Refused to/i.test(message.text())) blocked.push(message.text()); });

    await own.goto(companion.origin);
    await own.getByLabel('Setup code').fill(companion.setupCode());
    await own.getByLabel('New password').fill('a long enough password');
    await own.getByRole('button', { name: 'Set password' }).click();
    await own.getByLabel('Your tablet').selectOption('rm_pp_move');
    await own.getByLabel('One-time code').fill('abcdefgh');
    await own.getByRole('button', { name: 'Pair' }).click();

    await own.getByLabel('Search the gallery').fill(NAME);
    await own.getByRole('link', { name: new RegExp(NAME) }).click();
    await expect(own.getByLabel('Version').locator('option:checked')).toHaveText('Paper Pro Move');
    await expect(own.getByRole('img', { name: 'Preview 1' })).toBeVisible();
    await own.getByLabel('Folder').selectOption({ label: 'Planners' });
    await own.getByRole('button', { name: 'Send to tablet' }).click();
    await expect(own.getByText('Sent. It appears on your tablet after its next sync.')).toBeVisible();

    const sent = cloud.items().find(item => cloud.metadata(item.id).name === NAME);
    expect(cloud.metadata(sent.id).parent).toBe('aaaaaaaa-0000-4000-8000-000000000001');
    const sentPdf = Buffer.from(cloud.file(sent.id, `${sent.id}.pdf`)).toString('base64');
    const appPdf = await page.evaluate(async state => {
        const { generatePDF } = await import('/services/pdfService.ts');
        const bytes = new Uint8Array(await generatePDF(state, { variantId: 'move', output: 'arraybuffer' }));
        return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
    }, STATE);
    const pages = await readPages(page, sentPdf);
    expect(pages).toEqual(await readPages(page, appPdf));
    expect(pages.map(item => item.view.slice(2).map(Math.round))).toEqual([[260, 463], [260, 463], [260, 463], [260, 463]]);
    expect(pages[0].words.map(([word]) => word).join(' ')).toContain('Paper Pro Move Year');
    expect(pages.map(item => item.links.map(([, target]) => target))).toEqual([[1], [0], [0], [0]]);

    // Again: asks first. Reloading during the upload loses nothing.
    await own.getByRole('button', { name: 'Send another version' }).click();
    await own.getByRole('button', { name: 'Send to tablet' }).click();
    await expect(own.getByRole('heading', { name: 'Send another copy?' })).toBeVisible();
    cloud.setOffline(true);
    await own.getByRole('button', { name: 'Send another copy' }).click();
    await expect(own.getByText(/The connection to reMarkable was lost/)).toBeVisible({ timeout: 30_000 });
    await own.getByRole('link', { name: 'Sent', exact: true }).click();
    await own.reload();
    await expect(own.getByRole('listitem')).toHaveCount(2);
    const failed = own.getByRole('listitem').filter({ hasText: 'connection to reMarkable was lost' });
    const [download] = await Promise.all([own.waitForEvent('download'), failed.getByRole('link', { name: 'Download PDF' }).click()]);
    expect(readFileSync(await download.path()).subarray(0, 5).toString()).toBe('%PDF-');
    cloud.setOffline(false);
    await failed.getByRole('button', { name: 'Try again' }).click();
    await own.reload();
    await expect(own.getByText('Sent. It appears on your tablet after its next sync.')).toHaveCount(2);

    const after = files();
    expect(Object.fromEntries(Object.keys(before).map(name => [name, after[name]]))).toEqual(before);
    expect(cloud.items().filter(item => cloud.metadata(item.id).name === NAME)).toHaveLength(2);
    expect(blocked).toEqual([]);

    const shots = process.env.COMPANION_SHOTS;
    if (shots) {
        for (const [size, viewport] of Object.entries({ desktop: { width: 1280, height: 860 }, phone: { width: 390, height: 844 } })) {
            await own.setViewportSize(viewport);
            for (const [name, hash] of [['gallery', '#/'], ['planner', `#/planner/${project.id}`], ['sent', '#/sent'], ['tablet', '#/tablet']]) {
                await own.goto(`${companion.origin}/${hash}`);
                await own.waitForLoadState('networkidle');
                await own.screenshot({ path: `${shots}/${size}-${name}.png`, fullPage: true });
            }
        }
        await own.getByRole('button', { name: 'Unpair' }).click();
        await own.getByRole('heading', { name: 'Pair your reMarkable' }).waitFor();
        await own.screenshot({ path: `${shots}/phone-pair.png`, fullPage: true });
        await own.getByRole('button', { name: 'Sign out' }).click();
        await own.getByRole('heading', { name: 'Sign in' }).waitFor();
        await own.screenshot({ path: `${shots}/phone-signin.png`, fullPage: true });
    }
});
