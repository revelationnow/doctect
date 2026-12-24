import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

const gzipAsync = promisify(gzip);

// Sends JSON gzipped when the client accepts it. Neither Express nor the hosting front end compresses responses, and a
// published project state shrinks about fifteenfold (Daylight 2027: 6.9 MB to 0.45 MB).
export const sendJsonGzipped = async (req, res, body) => {
    res.vary('Accept-Encoding');
    if (!req.acceptsEncodings('gzip')) return res.json(body);
    const compressed = await gzipAsync(Buffer.from(JSON.stringify(body), 'utf8'));
    return res.set('Content-Encoding', 'gzip').type('json').send(compressed);
};
