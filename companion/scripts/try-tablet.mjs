// Sends one PDF to a real reMarkable, to prove the upload before anything is built on it.
// Usage: node companion/scripts/try-tablet.mjs <file.pdf> [more.pdf]
// The access it gets is kept in memory only and is gone when it ends.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { createTablet } from '../server/tablet.js';

const files = process.argv.slice(2);
if (files.length === 0) {
    console.error('Name at least one PDF to send.');
    process.exit(1);
}
const pdfs = files.map(file => ({ name: basename(file, '.pdf'), bytes: readFileSync(file) }));

const prompt = createInterface({ input: process.stdin, output: process.stdout });
console.log('Get a one-time code: https://my.remarkable.com/device/browser/connect');
console.log(`This will add ${pdfs.length} PDF${pdfs.length === 1 ? '' : 's'} to My files. It changes nothing else.`);
const code = await prompt.question('Code: ');
prompt.close();

try {
    const tablet = createTablet();
    const token = await tablet.pair(code);
    console.log('Paired.');
    for (const { name, bytes } of pdfs) {
        const sendId = randomUUID(), started = Date.now();
        const { documentId } = await tablet.addPdf(token, { sendId, name, bytes, folderId: null });
        const found = await tablet.findSend(token, sendId);
        console.log(`Sent "${name}" (${(bytes.length / 1e6).toFixed(2)} MB) in ${((Date.now() - started) / 1000).toFixed(1)} s.`
            + ` Read back from the account: ${found === documentId ? 'yes' : 'NO'}`);
    }
    console.log('\nNow sync the tablet and open each file. When you are done, remove this device at');
    console.log('https://my.remarkable.com (Devices); it is listed as a desktop app on Linux.');
} catch (error) {
    console.error(`Failed (${error.code ?? 'unknown'}): ${error.message}`);
    process.exit(1);
}
