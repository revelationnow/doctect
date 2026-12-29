// One password per server. The first visitor must also know the setup code from the server's log, so
// that nobody else on the network can claim a new server.
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import express from 'express';
import { rateLimit } from 'express-rate-limit';

const COOKIE = 'companion';
const SESSION_MS = 30 * 86_400_000;
const MIN_PASSWORD = 10, MAX_PASSWORD = 1000;
const derive = promisify(scrypt);

const sha256 = text => createHash('sha256').update(text).digest('hex');
const sameText = (a, b) => timingSafeEqual(Buffer.from(sha256(String(a))), Buffer.from(sha256(String(b))));

const hashPassword = async password => {
    const salt = randomBytes(16);
    return `${salt.toString('hex')}:${(await derive(password, salt, 64)).toString('hex')}`;
};
const passwordMatches = async (password, stored) => {
    if (typeof password !== 'string' || password.length > MAX_PASSWORD) return false;
    const [salt, hash] = stored.split(':').map(part => Buffer.from(part, 'hex'));
    return timingSafeEqual(await derive(password, salt, 64), hash);
};

export function createAuth({ store, log, secureCookie, now = Date.now }) {
    let setupCode = null;
    if (!store.getSetting('password')) {
        setupCode = randomBytes(6).toString('hex');
        log(`No password is set yet. Setup code: ${setupCode}`);
    }

    const readSessions = () => JSON.parse(store.getSetting('sessions') ?? '{}');
    const writeSessions = sessions => store.setSetting('sessions', JSON.stringify(sessions));
    const sessionOf = req => req.headers.cookie?.match(/(?:^|;\s*)companion=([a-f0-9]{64})(?:;|$)/)?.[1];
    const signedIn = req => {
        const session = sessionOf(req);
        return session !== undefined && (readSessions()[sha256(session)] ?? 0) > now();
    };
    const cookieOptions = { httpOnly: true, sameSite: 'strict', secure: secureCookie, path: '/' };
    const signIn = res => {
        const session = randomBytes(32).toString('hex');
        const live = Object.entries(readSessions()).filter(([, expires]) => expires > now());
        writeSessions({ ...Object.fromEntries(live), [sha256(session)]: now() + SESSION_MS });
        res.cookie(COOKIE, session, { ...cookieOptions, maxAge: SESSION_MS });
    };

    // Only the page sets this header, and a browser will not let another site add it.
    const fromPage = (req, res, next) => {
        if (['GET', 'HEAD'].includes(req.method) || req.get('X-Companion') === '1') return next();
        return res.status(403).json({ error: 'This request did not come from the companion page.' });
    };
    const guesses = rateLimit({
        windowMs: 60_000, limit: 5, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false,
        message: { error: 'Too many tries. Wait a minute.' },
        validate: { xForwardedForHeader: false }, // One password guards the server, so every caller shares one count.
        keyGenerator: () => 'everyone',
    });

    const router = express.Router();
    const json = express.json({ limit: '10kb' });
    router.use(fromPage);
    router.get('/api/session', (req, res) => {
        res.json({ needsSetup: !store.getSetting('password'), signedIn: signedIn(req) });
    });
    router.post('/api/setup', guesses, json, async (req, res) => {
        const { password } = req.body ?? {};
        if (store.getSetting('password')) return res.status(409).json({ error: 'This server already has a password.' });
        if (!sameText(req.body?.setupCode, setupCode)) return res.status(403).json({ error: 'That is not the setup code in the server log.' });
        if (typeof password !== 'string' || password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
            return res.status(400).json({ error: `Choose a password of at least ${MIN_PASSWORD} characters.` });
        }
        const hashed = await hashPassword(password);
        if (store.getSetting('password')) return res.status(409).json({ error: 'This server already has a password.' });
        store.setSetting('password', hashed);
        setupCode = null;
        signIn(res);
        return res.json({ ok: true });
    });
    router.post('/api/login', guesses, json, async (req, res) => {
        const stored = store.getSetting('password');
        if (!stored || !await passwordMatches(req.body?.password, stored)) return res.status(401).json({ error: 'That password is not right.' });
        signIn(res);
        return res.json({ ok: true });
    });
    router.post('/api/logout', (req, res) => {
        const session = sessionOf(req);
        if (session) {
            const { [sha256(session)]: ended, ...rest } = readSessions();
            writeSessions(rest);
        }
        res.clearCookie(COOKIE, cookieOptions);
        res.status(204).end();
    });

    return {
        router,
        requireSignIn: (req, res, next) => (signedIn(req) ? next() : res.status(401).json({ error: 'Sign in first.' })),
    };
}
