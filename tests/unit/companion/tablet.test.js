// @vitest-environment node
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeCloud, testHosts } from 'rmapi-js/testing';
import { TabletError, createTablet, documentName } from '../../../companion/server/tablet.js';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF');
const PLANNERS = 'aaaaaaaa-0000-4000-8000-000000000001';
const WORK = 'aaaaaaaa-0000-4000-8000-000000000002';
const OLD = 'aaaaaaaa-0000-4000-8000-000000000003';
const NOTES = 'aaaaaaaa-0000-4000-8000-000000000004';

let cloud, tablet, token;
beforeEach(() => {
    cloud = new FakeCloud();
    cloud.seeding()
        .folder(PLANNERS, 'Planners').folder(WORK, 'Work', PLANNERS).folder(OLD, 'Old', 'trash')
        .pdf(NOTES, 'Notes', PDF, WORK).put();
    tablet = createTablet({ clientOptions: { ...testHosts(), fetch: cloud.fetch, connect: cloud.connect } });
    token = cloud.deviceToken;
});

const contents = () => Object.fromEntries(cloud.items().flatMap(item => cloud.fileNames(item.id)
    .map(name => [name, Buffer.from(cloud.file(item.id, name)).toString('base64')])));
const send = { sendId: 'send-1', name: 'Daylight 2027', bytes: PDF, folderId: null };
const failure = promise => promise.then(() => { throw new Error('expected a failure'); }, error => error);

describe('pairing', () => {
    it('returns a token that works', async () => {
        const paired = await tablet.pair('abcdefgh');
        expect(typeof paired).toBe('string');
        expect(await tablet.listFolders(paired)).toHaveLength(2);
    });

    it('refuses a code of the wrong length and one the account refuses', async () => {
        await expect(tablet.pair('zz')).rejects.toMatchObject({ code: 'bad-code' });
        cloud.answerNext(400);
        await expect(tablet.pair('abcdefgh')).rejects.toMatchObject({ code: 'bad-code' });
    });

    it('says offline, not bad code, when the account cannot be reached', async () => {
        cloud.setOffline(true);
        await expect(tablet.pair('abcdefgh')).rejects.toMatchObject({ code: 'offline' });
    });
});

it('lists folders by path, without the trash', async () => {
    expect(await tablet.listFolders(token)).toEqual([
        { id: PLANNERS, path: 'Planners' }, { id: WORK, path: 'Planners / Work' },
    ]);
});

describe('adding a PDF', () => {
    it('adds one document and leaves everything else byte for byte unchanged', async () => {
        const before = contents(), count = cloud.items().length;
        const { documentId } = await tablet.addPdf(token, send);
        expect(cloud.items()).toHaveLength(count + 1);
        expect(cloud.isWhole()).toBe(true);
        expect(cloud.metadata(documentId).name).toBe('Daylight 2027');
        expect(Buffer.from(cloud.file(documentId, `${documentId}.pdf`)).equals(PDF)).toBe(true);
        expect(contents()).toMatchObject(before);
    });

    it('puts it in the chosen folder', async () => {
        const { documentId } = await tablet.addPdf(token, { ...send, folderId: WORK });
        expect(cloud.metadata(documentId).parent).toBe(WORK);
    });

    it('refuses a folder that is gone or in the trash', async () => {
        await expect(tablet.addPdf(token, { ...send, folderId: OLD })).rejects.toMatchObject({ code: 'folder-gone' });
        cloud.removeItem(PLANNERS);
        await expect(tablet.addPdf(token, { ...send, folderId: PLANNERS })).rejects.toMatchObject({ code: 'folder-gone' });
    });

    it('refuses bytes that are not a PDF without contacting the account', async () => {
        cloud.setOffline(true);
        await expect(tablet.addPdf(token, { ...send, bytes: Buffer.from('nope') })).rejects.toMatchObject({ code: 'not-pdf' });
    });

    it('adds one document when answers are lost or another device writes first', async () => {
        const count = cloud.items().length;
        cloud.loseAnswers(2);
        await tablet.addPdf(token, send);
        cloud.stealRaces(2);
        await tablet.addPdf(token, { ...send, sendId: 'send-2' });
        expect(cloud.items()).toHaveLength(count + 2);
    });
});

it('finds a document by the send that made it', async () => {
    const { documentId } = await tablet.addPdf(token, send);
    expect(await tablet.findSend(token, 'send-1')).toBe(documentId);
    expect(await tablet.findSend(token, 'other')).toBeNull();
});

it('does not claim a send is missing when a document could not be read', async () => {
    cloud.writeFile(NOTES, `${NOTES}.content`, Buffer.from('not json'));
    await expect(tablet.findSend(token, 'send-1')).rejects.toBeInstanceOf(TabletError);
});

it.each([
    ['unpaired', () => { cloud.revokeDevice(); cloud.expireAllSessions(); }],
    ['offline', () => cloud.setOffline(true)],
    ['offline', () => cloud.serverErrors(500)],
])('reports %s without revealing the token', async (code, breakIt) => {
    breakIt();
    for (const call of [() => tablet.addPdf(token, send), () => tablet.listFolders(token), () => tablet.findSend(token, 'x')]) {
        const error = await failure(call());
        expect(error).toMatchObject({ name: 'TabletError', code });
        expect(`${error.stack}${JSON.stringify(error)}${error.cause ?? ''}`).not.toContain(token);
    }
});

it('reports a stored token that cannot be read as unpaired, without revealing it', async () => {
    const error = await failure(tablet.listFolders('broken-secret'));
    expect(error).toMatchObject({ code: 'unpaired' });
    expect(`${error.stack}${error.cause ?? ''}`).not.toContain('broken-secret');
});

it('makes a readable document name from any title', () => {
    expect(documentName('  A/B 📅\n')).toBe('A/B 📅');
    expect(documentName('two\n lines\u0007')).toBe('two lines');
    expect(documentName(' \n')).toBe('Untitled planner');
    expect(documentName(undefined)).toBe('Untitled planner');
    expect([...documentName('📅'.repeat(300))]).toHaveLength(120);
});

describe('add-only', () => {
    const root = join(import.meta.dirname, '../../../companion');
    const sources = readdirSync(root, { recursive: true }).map(String)
        .filter(file => /\.(m?js|tsx?)$/.test(file) && !/(^|\/)(node_modules|dist)\//.test(file));
    const read = file => readFileSync(join(root, file), 'utf8');

    it('is the only file that can reach the reMarkable library', () => {
        expect(existsSync(join(root, 'server/tablet.js'))).toBe(true);
        expect(sources.filter(file => /['"]rmapi-js/.test(read(file)))).toEqual(['server/tablet.js']);
    });

    it('uses only the calls that pair, read and add', () => {
        const used = new Set();
        const imported = new Set();
        const visit = node => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) return node.forEach(visit);
            if (node.type === 'ImportDeclaration' && node.source.value === 'rmapi-js') {
                node.specifiers.forEach(item => imported.add(item.imported?.name ?? '*'));
            }
            if (node.type === 'MemberExpression' && ['client', 'DeviceToken', 'Client'].includes(node.object.name)) {
                used.add(node.computed ? '[computed]' : `${node.object.name}.${node.property.name}`);
            }
            Object.entries(node).forEach(([key, value]) => { if (key !== 'loc') visit(value); });
        };
        visit(parse(read('server/tablet.js'), { sourceType: 'module' }).program);
        expect([...used].sort()).toEqual([
            'DeviceToken.parse', 'DeviceToken.register', 'client.createDocument', 'client.listItems', 'client.listItemsWithContent',
        ]);
        expect([...imported].filter(name => !/Error$/.test(name)).sort()).toEqual(['Client', 'DeviceToken']);
    });
});
