// Everything the companion remembers, in one folder: settings (the reMarkable token among them), the
// record of sends, the project data each PDF was made from, and PDFs that have not arrived yet.
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';

const COLUMNS = {
    id: 'id', galleryId: 'gallery_id', name: 'name', commitId: 'commit_id', variantId: 'variant_id', variantName: 'variant_name',
    folderId: 'folder_id', status: 'status', error: 'error', documentId: 'document_id', pdfSha256: 'pdf_sha256',
    pageCount: 'page_count', createdAt: 'created_at', sentAt: 'sent_at',
};
const SELECT = `SELECT ${Object.entries(COLUMNS).map(([key, column]) => `${column} AS "${key}"`).join(', ')} FROM sends`;

const safeId = id => {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) throw new Error('Not a send id.');
    return id;
};
const columnOf = key => {
    if (!Object.hasOwn(COLUMNS, key)) throw new Error('Not a send field.');
    return COLUMNS[key];
};

export function openStore(dataDir) {
    const projects = join(dataDir, 'projects'), pdfs = join(dataDir, 'pdfs'), file = join(dataDir, 'companion.db');
    for (const folder of [dataDir, projects, pdfs]) mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(dataDir, 0o700); // A mounted volume exists already, with whatever mode it was given.
    closeSync(openSync(file, 'a', 0o600)); // Made private before SQLite first writes to it.
    chmodSync(file, 0o600);

    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.pragma('secure_delete = ON'); // Overwrites what is deleted, so that a forgotten token is really gone.
    db.exec(`
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sends (
            id TEXT PRIMARY KEY, gallery_id TEXT NOT NULL, name TEXT NOT NULL, commit_id TEXT NOT NULL,
            variant_id TEXT NOT NULL, variant_name TEXT NOT NULL, folder_id TEXT, status TEXT NOT NULL, error TEXT,
            document_id TEXT, pdf_sha256 TEXT, page_count INTEGER, created_at INTEGER NOT NULL, sent_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS sends_by_gallery ON sends (gallery_id);
    `);

    const projectPath = id => join(projects, `${safeId(id)}.json.gz`);
    const pdfPath = id => join(pdfs, `${safeId(id)}.pdf`);

    return {
        getSetting: key => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null,
        setSetting: (key, value) => {
            db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
        },
        deleteSetting: key => {
            db.prepare('DELETE FROM settings WHERE key = ?').run(key);
            db.pragma('wal_checkpoint(TRUNCATE)'); // The write-ahead log still holds the old value until then.
        },

        createSend: row => {
            const keys = Object.keys(row);
            db.prepare(`INSERT INTO sends (${keys.map(columnOf).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
                .run(...keys.map(key => row[key]));
        },
        updateSend: (id, patch) => {
            const keys = Object.keys(patch);
            db.prepare(`UPDATE sends SET ${keys.map(key => `${columnOf(key)} = ?`).join(', ')} WHERE id = ?`)
                .run(...keys.map(key => patch[key]), id);
        },
        getSend: id => db.prepare(`${SELECT} WHERE id = ?`).get(id) ?? null,
        listSends: () => db.prepare(`${SELECT} ORDER BY created_at DESC, rowid DESC`).all(),
        /** Earlier sends that are, or may be, on the tablet. */
        findSent: galleryId => db.prepare(`${SELECT} WHERE gallery_id = ? AND status IN ('sent', 'sending', 'unsure') ORDER BY created_at DESC`).all(galleryId),

        writeProject: (id, json) => {
            const path = projectPath(id), partial = `${path}.partial`;
            writeFileSync(partial, gzipSync(json), { mode: 0o600 });
            renameSync(partial, path);
        },
        readProject: id => gunzipSync(readFileSync(projectPath(id))).toString('utf8'),
        pdfPath,
        deletePdf: id => { rmSync(pdfPath(id), { force: true }); },
        close: () => { db.close(); },
    };
}
