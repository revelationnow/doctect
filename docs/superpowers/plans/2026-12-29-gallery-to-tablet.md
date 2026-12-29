# Gallery to Tablet Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A self-hosted server whose own page browses the public gallery and sends a chosen planner to the owner's reMarkable.

**Architecture:** An Express server in `companion/server` proxies the public gallery, keeps the reMarkable token and a record of sends in SQLite, and uploads through one add-only module. A React page in `companion/web` makes the PDF in the browser with the app's own `generatePDF` and hands it to the server.

**Tech Stack:** Node 22, Express 5, better-sqlite3, rmapi-js 15.0.0, React 19, Vite 6, Vitest, Playwright, Docker.

**Spec:** `docs/superpowers/specs/2026-12-29-gallery-to-tablet-design.md`

## Global Constraints

- Work on `feat/tablet-companion` in `.worktrees/tablet-companion`. Do not merge, push or deploy.
- Never start the main app's server with the main checkout's `.env`; use `env -u DATABASE_URL` and a scratch `SQLITE_PATH`. Run tests with `TMPDIR=/tmp`.
- `rmapi-js` is pinned to exactly `15.0.0` and imported only by `companion/server/tablet.js` and tests.
- Add-only: `tablet.js` may call only `DeviceToken.register`, `DeviceToken.parse`, `listItems`, `listItemsWithContent` and `createDocument`.
- The reMarkable token is never in a response, a log line or an error message.
- The server never runs generator scripts, and fetches only from `GALLERY_URL`.
- Settings: `GALLERY_URL` (required), `PORT` (default 8080), `DATA_DIR` (default `/data`), `MAX_PDF_MB` (default 200), `MAX_PROJECT_MB` (default 100), `SECURE_COOKIE` (default off; `1` behind HTTPS).
- Automated tests use `rmapi-js/testing` and never contact reMarkable. Real-account steps run only with the user present, using a code they give.
- The companion is not part of the main site's Docker image. The only changes to existing app code are the font callback in Task 6 and development dependencies.

## Checked against the library before planning

Probed with `rmapi-js/testing`:

- `extraMetadata: { companionSend: id }` is stored in the document and can be read back, so an upload with a lost answer can be recognised.
- One to three lost answers and two lost races are handled inside the library, adding one document.
- `createDocument` accepts bytes that are not a PDF, so we check the `%PDF-` header.
- It records every PDF as one page. Its source says the tablet corrects this on first open. **Unproven, so Task 2 is a gate.**

## Review Focus

1. The answer to the final upload request is lost: the user must not get two copies, or be told "failed" when it arrived. (Task 5)
2. The server restarts in the middle of a send: the send must not stay on "Sending" forever. (Task 5)
3. The gallery project is republished between opening it and sending: the record must hold the project data the PDF was really made from. (Task 4)
4. The browser tab closes while the PDF is being made: the send must be cancellable and must not block another. (Task 5)
5. Names with slashes, emoji, 200 characters or nothing at all still reach the tablet with a readable name. (Task 1)

## File Structure

| File | Responsibility |
|---|---|
| `companion/server/tablet.js` | The only code that talks to reMarkable |
| `companion/server/store.js` | SQLite and files in `DATA_DIR` |
| `companion/server/auth.js` | First-time setup, password, sessions |
| `companion/server/gallery.js` | Reads the public gallery |
| `companion/server/sends.js` | The life of one send |
| `companion/server/app.js`, `index.js` | Routes; settings and startup |
| `companion/web/` | The page |
| `companion/package.json`, `Dockerfile`, `README.md` | Packaging and guide |
| `tests/unit/companion/*.test.js` | Server and page tests |

---

### Task 1: Add-only tablet module

**Files:** Create `companion/server/tablet.js`, `tests/unit/companion/tablet.test.js`. Modify `package.json` (`rmapi-js` `15.0.0` in `devDependencies`).

**Interfaces:**
- Produces: `createTablet({ clientOptions = {} })` returning
  - `pair(code: string): Promise<string>` (token text)
  - `listFolders(token): Promise<{ id: string, path: string }[]>`, sorted by path, trash excluded
  - `addPdf(token, { sendId, name, bytes, folderId }): Promise<{ documentId: string }>`; `folderId` null means My files
  - `findSend(token, sendId): Promise<string | null>`
- Produces: `class TabletError extends Error { code: 'bad-code' | 'unpaired' | 'offline' | 'folder-gone' | 'rejected' | 'not-pdf' }`
- Produces: `documentName(name: string): string`

- [ ] **Step 1: Write failing tests** (`// @vitest-environment node`, using `FakeCloud` and `testHosts`)

```js
expect(cloud.items()).toHaveLength(before + 1);
expect(cloud.isWhole()).toBe(true);
expect(rootFilesOf(existing)).toEqual(filesBefore);              // every seeded item byte for byte unchanged
expect(await tablet.findSend(token, 'send-1')).toBe(documentId);
expect(await tablet.findSend(token, 'other')).toBeNull();
await expect(tablet.addPdf(token, { ...send, bytes: Buffer.from('nope') })).rejects.toMatchObject({ code: 'not-pdf' });
await expect(tablet.pair('zz')).rejects.toMatchObject({ code: 'bad-code' });
// revokeDevice + expireAllSessions -> 'unpaired'; setOffline and serverErrors(50) -> 'offline'; removed folder -> 'folder-gone'
expect(String(error) + JSON.stringify(error)).not.toContain(token);
expect(documentName('  A/B 📅\n')).toBe('A/B 📅');
expect(documentName('')).toBe('Untitled planner');
expect([...documentName('x'.repeat(300))]).toHaveLength(120);
```

Also a source test: collect every `.name(` call on `client` or `DeviceToken` in `tablet.js` with `@babel/parser` and assert the set equals the five allowed in Global Constraints; assert no other file under `companion/` imports `rmapi-js`.

- [ ] **Step 2: Run, expect failure:** `TMPDIR=/tmp npx vitest run tests/unit/companion/tablet.test.js`
- [ ] **Step 3: Implement.** Map library errors by class: `ConnectCodeError` and a 4xx `ResponseError` while pairing to `bad-code`; `UnauthorizedError` to `unpaired`; `ParentNotFoundError` and `ParentInTrashError` to `folder-gone`; anything with `transient` true to `offline`; the rest to `rejected`. Register as `desktop-linux`.
- [ ] **Step 4: Run, expect pass.** Then `npx tsc --noEmit`.
- [ ] **Step 5: Commit** `feat(companion): add-only reMarkable module`

### Task 2: GATE - prove it on the real tablet

**Files:** Create `companion/scripts/try-tablet.mjs`.

**Interfaces:** Consumes `createTablet`. Reads the code from standard input, keeps the token in memory only, sends one PDF and prints the document ID.

- [ ] **Step 1: Write the script.** Before sending, print how many items the account has; after, print the count again and whether it grew by exactly one.
- [ ] **Step 2: With the user present,** they create a code at my.remarkable.com and run the script with the two-page `ink-test-neat.pdf`.
- [ ] **Step 3: User checks on the Move:** it appears after a sync, **both pages show**, existing files are untouched.
- [ ] **Step 4: Repeat with a 20-page gallery PDF** that has links; check that all pages show and links work.
- [ ] **Step 5: User removes the test device** at my.remarkable.com. Record results in the spec under "Checking it works" and commit.

**If pages are missing, stop.** The candidate fix is reMarkable's own upload route, which builds the document on their side (`client.raw().ingest`). It cannot carry our send ID, so Task 5's lost-answer check would need a different design. Go back to the user.

### Task 3: Storage and sign-in

**Files:** Create `companion/server/store.js`, `companion/server/auth.js`, `tests/unit/companion/store.test.js`, `tests/unit/companion/auth.test.js`.

**Interfaces:**
- `openStore(dataDir)` returning `{ getSetting(key), setSetting(key, value), deleteSetting(key), createSend(row), updateSend(id, patch), getSend(id), listSends(), findSent(galleryId), writeProject(id, json), readProject(id), pdfPath(id), deletePdf(id), close() }`
- Send row: `{ id, galleryId, name, commitId, variantId, variantName, folderId, status, error, documentId, pdfSha256, pageCount, createdAt, sentAt }`; `status` is `'making' | 'sending' | 'sent' | 'failed' | 'unsure' | 'cancelled'`
- `createAuth({ store, log, secureCookie })` returning `{ router, requireSignIn }`; routes `GET /api/session`, `POST /api/setup { setupCode, password }`, `POST /api/login { password }`, `POST /api/logout`

- [ ] **Step 1: Write failing tests**

```js
expect(statSync(dataDir).mode & 0o777).toBe(0o700);
expect(statSync(join(dataDir, 'companion.db')).mode & 0o777).toBe(0o600);
// setup: wrong code 403; right code once 200; a second setup 409; password under 10 characters 400
// login: wrong 401; six wrong tries in a minute 429; cookie is HttpOnly, SameSite=Strict, and Secure when secureCookie
// a changing request without the header 'X-Companion: 1' is refused with 403
// sessions survive a reopen of the store and end on logout
expect(readFileSync(dbFile).includes(password)).toBe(false);
```

- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Implement.** Password with `crypto.scrypt` and a random salt, compared with `timingSafeEqual`; session tokens are 32 random bytes, stored as SHA-256, valid 30 days. The setup code is logged only while no password exists. Project data is stored gzipped at `projects/<id>.json.gz`.
- [ ] **Step 4: Run, expect pass.**
- [ ] **Step 5: Commit** `feat(companion): storage and sign-in`

### Task 4: Reading the gallery

**Files:** Create `companion/server/gallery.js`, `tests/unit/companion/gallery.test.js` (against a local `http` server).

**Interfaces:** `createGallery({ baseUrl, maxProjectBytes, fetch })` returning
- `search(query)`, `facets()`, `detail(id)`: the gallery's own JSON (`GalleryItem`, `GalleryFacets`, `GalleryDetail` in `services/cloudApi.ts`)
- `thumbnail(id): Promise<{ type, bytes }>`
- `project(id): Promise<{ name, commitId, state }>`
- Errors: `class GalleryError { code: 'unreachable' | 'not-found' | 'too-big' | 'changed' | 'bad-answer' }`

- [ ] **Step 1: Write failing tests**

```js
// only q, tags, category, format, sort and page are passed on; anything else is dropped
// an id that is not /^[A-Za-z0-9_-]{1,100}$/ is refused with no request made
// a redirect to another origin is refused; a non-image thumbnail is 'bad-answer'
// a body over maxProjectBytes after decompression stops early with 'too-big'
// republished once during the read: result has the new commitId and the new state
// republished during every read: 'changed' after 3 tries
```

- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Implement.** `project` reads `headCommitId` from the detail, then the state, then the detail again, and retries if it differs, because the state response does not name its commit. Time limits: 15 s, and 120 s for a project.
- [ ] **Step 4: Run, expect pass.**
- [ ] **Step 5: Commit** `feat(companion): read the public gallery`

### Task 5: Sending, and the routes

**Files:** Create `companion/server/sends.js`, `companion/server/app.js`, `companion/server/index.js`, `tests/unit/companion/sends.test.js`, `tests/unit/companion/app.test.js`.

**Interfaces:**
- `createSends({ store, gallery, tablet, maxPdfBytes })` returning `{ start({ galleryId, variantId, folderId, allowDuplicate }), project(id), receivePdf(id, stream, { pageCount }), retry(id), cancel(id), recover() }`
- `createApp({ store, gallery, tablet, settings, log })` returning an Express app
- Routes, all behind `requireSignIn` apart from the auth routes:

| Route | Does |
|---|---|
| `GET /api/gallery`, `/facets`, `/:id`, `/api/thumbnails/:id` | Gallery reads |
| `GET /api/tablet`, `POST /api/tablet/pair`, `DELETE /api/tablet`, `GET /api/tablet/folders` | `{ paired }`, pair, unpair, folders |
| `POST /api/sends` | 201 with the send; 409 `{ code: 'already-sent', sends }` unless `allowDuplicate` |
| `GET /api/sends`, `/:id`, `/:id/project`, `/:id/pdf` | List, status, project data, kept PDF |
| `PUT /api/sends/:id/pdf`, `POST /:id/retry`, `POST /:id/cancel` | Give the PDF (202), try again, cancel |

- [ ] **Step 1: Write failing tests**

```js
// happy path: making -> sending -> sent, documentId set, PDF file deleted, checksum and project data kept
cloud.loseAnswers(50);              // send ends 'failed' with code 'offline' and the PDF kept
// then retry with the cloud back: exactly one new document
// tablet.addPdf adds the document and then throws 'offline': retry finds it, makes no second copy, status 'sent'
// tablet.findSend itself fails on retry: status 'unsure', nothing uploaded
// recover(): 'sending' rows are checked with findSend -> 'sent' if found, else 'failed'; 'making' -> 'cancelled'
// 'unpaired' keeps the PDF, clears nothing else, and GET /api/tablet reports paired: false
// a PDF over the limit: 413, partial file removed; not a PDF: 400
// two PUTs for one send: the second is 409; cancel during 'making' allows a new send
// every route without a session: 401; no response in the whole suite contains the token
// unknown variantId: 400
```

- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Implement.** Uploads run one at a time. Every retry calls `findSend` first. Set a content security policy: scripts and API calls from self only, plus font requests to `https://raw.githubusercontent.com` and `https://cdn.jsdelivr.net`; a test checks that every host in `FONT_URLS` is allowed. `index.js` stops with a clear message when `GALLERY_URL` is missing or is not http(s).
- [ ] **Step 4: Run, expect pass.**
- [ ] **Step 5: Commit** `feat(companion): send a planner and survive interruptions`

### Task 6: Tell callers when a font fails

**Files:** Modify `services/pdfService.ts` (options at 727, font loading near 846). Test: `tests/unit/pdfFontFailure.test.ts`.

**Interfaces:** Produces `GeneratePDFOptions.onFontError?: (family: string, variant: string) => void`.

- [ ] **Step 1: Failing test:** with `fetch` failing for one family, `onFontError` is called once with that family and variant, and the PDF is still made. Without the option, behaviour is unchanged.
- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Add the callback** in the existing `catch`, keeping the `console.error`.
- [ ] **Step 4: Run** the new test and `tests/unit/pdf*.test.ts`; expect pass.
- [ ] **Step 5: Commit** `feat(pdf): report fonts that could not be loaded`

### Task 7: The page

**Files:** Create `companion/web/index.html`, `main.tsx`, `App.tsx`, `api.ts`, `makePdf.ts`, `variants.ts`, `screens/{Setup,SignIn,Pair,Browse,Planner,Sent}.tsx`, `companion/vite.config.ts`, `tests/unit/companion/web.test.tsx`.

**Interfaces:**
- `makePdf(project, variantId, { onProgress, onFontError }): Promise<{ bytes: ArrayBuffer, pageCount: number }>`, using `loadProjectState`, `computePageOrder` and `generatePDF`
- `orderVariants(state, profileId): { id, name, matches }[]`: matching page shape first (aspect ratio within 2% of the `DEVICE_PROFILES` entry), otherwise the project's order

- [ ] **Step 1: Write failing tests**

```tsx
expect(orderVariants(daylightLike, 'rm_pp_move')[0].name).toBe('Paper Pro Move - Light');
expect(screen.getByText(/access to your whole reMarkable account/)).toBeVisible();   // before the code field
expect(screen.getByText('Keep this tab open until the PDF is made.')).toBeVisible();
expect(screen.getByRole('status')).toHaveTextContent('Sent. It appears on your tablet after its next sync.');
// already sent: asks "Send another copy?" and says the first copy is not replaced
// font failure: warns, with "Send anyway" and "Cancel"
// 'failed': "Try again" and "Download PDF"; 'unsure': says to check the tablet first
// 'unpaired': links to Pair and keeps the send
// leaving the page while making: browser warning; after 'sending' starts: none
```

- [ ] **Step 2: Run, expect failure.**
- [ ] **Step 3: Implement** in the app's existing visual language (Tailwind classes, Lucide icons). Every control has a label and works by keyboard. The tablet model is chosen on the Pair screen and stored on the server.
- [ ] **Step 4: Run, expect pass.** `npx tsc --noEmit`; `npx vite build -c companion/vite.config.ts`.
- [ ] **Step 5: Look at every screen** at desktop and phone sizes and fix what looks wrong.
- [ ] **Step 6: Commit** `feat(companion): browse and send from the page`

### Task 8: Whole-path browser test

**Files:** Create `tests/e2e/companion.spec.js`, `tests/e2e/companion-server.mjs` (real companion server, real gallery API on a scratch database, `FakeCloud` as reMarkable). Modify `playwright.config.cjs` only if a separate project is needed.

- [ ] **Step 1: Write the test:** set up, pair, search, choose a version, send, see "Sent". Then compare the PDF in the fake cloud with one made by the main app for the same version: same page count, page sizes, links and extracted text on every page.
- [ ] **Step 2: Add:** reload while sending shows the right status; sending again asks first; items seeded in the fake cloud are unchanged at the end.
- [ ] **Step 3: Run** with ports 4200-4300 and `SQLITE_PATH` in scratch; expect pass. Then the existing `gallery.spec.js`.
- [ ] **Step 4: Commit** `test(companion): gallery to tablet in a browser`

### Task 9: Docker and guide

**Files:** Create `companion/package.json` (runtime: express, express-rate-limit, better-sqlite3, rmapi-js), `companion/package-lock.json`, `companion/Dockerfile`, `companion/compose.example.yml`, `companion/README.md`.

- [ ] **Step 1: Dockerfile:** two stages on `node:22-slim`; the final image has only the server, the built page and runtime packages, runs as a non-root user, and declares `/data` as a volume.
- [ ] **Step 2: Check:** build; start with an empty volume; the setup code is in the log; restart and still signed in; the image contains no `.env`, `server/` or `*.db`; the main `Dockerfile`'s image contains no `companion/`.
- [ ] **Step 3: Guide:** start, set up, pair, send, unpair, back up `/data`, HTTPS through a reverse proxy, and plain warnings: access is to the whole account, it is unofficial and may break, do not expose it directly to the internet.
- [ ] **Step 4: Commit** `feat(companion): Docker image and guide`

### Task 10: Final checks

- [ ] **Step 1:** Full unit suite in three shards, then the Chromium browser suite in shards (not at the same time as the unit tests). `device_export.spec.js:34` already fails on `main`.
- [ ] **Step 2: With the user present,** run the Docker image, pair the Move, send the two-page PDF and then Daylight 2027 (Paper Pro Move). Check pages, links, and that existing files are untouched. Record PDF size and the time for each step.
- [ ] **Step 3:** Update the spec with the results. Regenerate the onboarding bundle and commit.
- [ ] **Step 4:** Report to the user. Merging and publishing the image each need their approval.
