// @vitest-environment node
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createGallery } from '../../../companion/server/gallery.js';

let server, gallery, seen, answer;
beforeEach(async () => {
    seen = [];
    server = createServer((req, res) => { seen.push(req.url); answer(req, res); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    gallery = createGallery({ baseUrl: `http://127.0.0.1:${server.address().port}`, maxProjectBytes: 10_000 });
});
afterEach(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
const json = (res, body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

it('passes on only the filters the gallery knows', async () => {
    answer = (req, res) => json(res, { items: [] });
    await gallery.search({ q: 'a b', tags: 'x,y', category: 'planners', format: 'a4', sort: 'recent', page: '2', limit: '9999', evil: '1', minRating: ['1', '2'] });
    const url = new URL(seen[0], 'http://x');
    expect(url.pathname).toBe('/api/gallery');
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: 'a b', tags: 'x,y', category: 'planners', format: 'a4', sort: 'recent', page: '2' });
});

it('refuses an odd id without asking the gallery', async () => {
    for (const id of ['../admin', 'a/b', '', 'x'.repeat(101), 'a?b']) {
        await expect(gallery.detail(id)).rejects.toMatchObject({ code: 'not-found' });
        await expect(gallery.thumbnail(id)).rejects.toMatchObject({ code: 'not-found' });
        await expect(gallery.project(id)).rejects.toMatchObject({ code: 'not-found' });
    }
    expect(seen).toEqual([]);
});

it('does not follow a redirect', async () => {
    answer = (req, res) => { res.writeHead(302, { location: 'http://169.254.169.254/' }); res.end(); };
    await expect(gallery.facets()).rejects.toMatchObject({ code: 'bad-answer' });
});

it('tells missing, broken and unreachable apart', async () => {
    answer = (req, res) => json(res, {}, 404);
    await expect(gallery.detail('g1')).rejects.toMatchObject({ code: 'not-found' });
    answer = (req, res) => json(res, {}, 503);
    await expect(gallery.detail('g1')).rejects.toMatchObject({ code: 'unreachable' });
    answer = (req, res) => { res.end('<html>'); };
    await expect(gallery.detail('g1')).rejects.toMatchObject({ code: 'bad-answer' });
    const nowhere = createGallery({ baseUrl: 'http://127.0.0.1:1', maxProjectBytes: 10 });
    await expect(nowhere.facets()).rejects.toMatchObject({ code: 'unreachable' });
});

it('passes on a preview only when it is a plain image', async () => {
    answer = (req, res) => { res.writeHead(200, { 'content-type': 'image/png' }); res.end('png'); };
    expect(await gallery.thumbnail('t1')).toEqual({ type: 'image/png', bytes: Buffer.from('png') });
    for (const type of ['text/html', 'image/svg+xml']) {
        answer = (req, res) => { res.writeHead(200, { 'content-type': type }); res.end('x'); };
        await expect(gallery.thumbnail('t1')).rejects.toMatchObject({ code: 'bad-answer' });
    }
});

const publish = (commits, state = commit => ({ madeBy: commit })) => {
    let details = 0, current;
    answer = (req, res) => {
        if (req.url.endsWith('/state')) return json(res, { name: 'Daylight', state: state(current) });
        current = commits[Math.min(details, commits.length - 1)];
        details += 1;
        return json(res, { project: { id: 'g1', headCommitId: current } });
    };
};

it('returns a project with the commit it belongs to and its exact text', async () => {
    publish(['c1']);
    const project = await gallery.project('g1');
    expect(project).toMatchObject({ name: 'Daylight', commitId: 'c1', state: { madeBy: 'c1' } });
    expect(project.json).toBe('{"name":"Daylight","state":{"madeBy":"c1"}}');
});

it('reads again when the planner is republished meanwhile', async () => {
    publish(['c1', 'c2']);
    expect(await gallery.project('g1')).toMatchObject({ commitId: 'c2', state: { madeBy: 'c2' } });
});

it('gives up when it keeps changing', async () => {
    publish(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']);
    await expect(gallery.project('g1')).rejects.toMatchObject({ code: 'changed' });
    expect(seen.filter(url => url.endsWith('/state'))).toHaveLength(3);
});

it('stops reading a project that unpacks to more than the limit', async () => {
    answer = (req, res) => {
        if (!req.url.endsWith('/state')) return json(res, { project: { headCommitId: 'c1' } });
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        return res.end(gzipSync(JSON.stringify({ name: 'x', state: 'a'.repeat(1_000_000) })));
    };
    await expect(gallery.project('g1')).rejects.toMatchObject({ code: 'too-big' });
});
