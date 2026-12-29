# Self-hosted companion, step 1: gallery to tablet

**Date:** 2026-12-29
**Status:** Approved 2026-12-29. Built, tested on a Paper Pro Move.

## Why

People who find a planner in the gallery must download the PDF and copy it to their tablet by hand. A small server they run themselves can do both steps, while they keep sole control of their reMarkable account.

The same server is the base for step 2: reading ticks and handwriting back into task and calendar apps. Step 2 gets its own design once the ink test shows that strokes can be matched to boxes.

## Goals

- Start one Docker container, pair a reMarkable once, then send any public gallery planner to the tablet from the server's own page.
- The PDF Architect web app never knows the server exists.
- The reMarkable token never leaves the user's server.
- Open source under MIT, like the rest of the project.

## Not in step 1

- Reading ink, handwriting recognition, Todoist or calendars
- Private cloud projects
- Tablets other than reMarkable, and rmfakecloud
- Replacing or updating a planner already on the tablet
- Several users on one server, or hosting it for other people

## What would make it a failure

- It changes or deletes something already on the tablet.
- It says "sent" when the upload did not finish.
- It needs technical work after the container starts.

## What the user sees

1. **First start.** Open the server's page and choose a password.
2. **Pair.** Follow a link to my.remarkable.com, copy the code, paste it. The page says plainly that this gives the server access to the whole reMarkable account, that reMarkable offers no narrower access that we found, and how to remove it.
3. **Browse.** Search and filter the gallery, with previews.
4. **Send.** Pick a version. Versions that match the chosen tablet model come first.

```
 Daylight 2027                        by anoop
 [preview] [preview] [preview]
 Version   ( Paper Pro Move - Light     v )
 Folder    ( My files                   v )
                              [Send to tablet]

 Making the PDF   412 of 1,203 pages
 Sending          ...
 Sent. It appears on your tablet after its next sync.
```

5. **Sent list.** What was sent, when, which version, and any failures with a **Try again** button.

Sending a planner that was sent before asks first, then adds a second copy. It never replaces the first, which may have handwriting in it.

## How it works

```
 Gallery  <-- fetch --  Companion server  -- upload -->  reMarkable cloud
                          |          ^
                    project data     | finished PDF
                          v          |
                       Browser page (makes the PDF)
```

- **Gallery.** The list, details, previews and project data are already public. The server fetches them and passes them to its page, because the gallery accepts browser requests only from approved sites. No gallery change is needed. Each send counts as a gallery download under the existing once-a-day rule.
- **PDF.** The gallery stores projects, not PDFs. The page runs the app's existing `generatePDF` code in the browser, so the result matches the app's own export. The tab must stay open until the PDF is made; the page says so.
- **Upload.** `rmapi-js` (MIT, version 15, Node 22 or later) adds the PDF as a new document.
- **Record.** For each send, the server stores the gallery project, its published commit, the version, the tablet's document ID, a checksum of the PDF, and the exact project data used. Step 2 needs these to know where every box is.

## Safety

- **Add-only.** One small module holds every call to reMarkable. It can pair, list folders and add a document. It has no rename, move, change or delete call, and a test fails if one is added. This is our limit, not one reMarkable enforces.
- **Token.** Stored in the data volume, readable only by the server's user. Never sent to the page or written to logs. **Unpair** deletes it here and links to the reMarkable page where the device must also be removed.
- **Access.** Every page and request needs the password, apart from first-time setup. Setup is protected by a one-time code printed in the container log, so someone else on the network cannot claim a new server first.
- **Gallery content is untrusted.** The server treats project data as data and never runs generator scripts. It fetches only from the configured gallery address, with size limits.
- **Outside access.** Meant for a home network. The guide covers HTTPS through a reverse proxy, and advises against exposing it directly.

## When things go wrong

| Case | What happens |
|---|---|
| Gallery unreachable | Says so. The Sent list still works. |
| Token refused | Asks to pair again. Nothing already sent is lost. |
| reMarkable changed its cloud | The send fails with a clear message and the PDF can be downloaded instead. |
| Connection drops during upload | Before any retry, the server checks whether the document arrived, so a retry does not make a second copy. If it cannot tell, it asks. |
| Another device syncs at the same moment | The server re-reads the account and tries again a limited number of times. |
| A font cannot be loaded | The page warns before sending. |

## Approaches

| | How | Trade-off |
|---|---|---|
| **A. Server page, PDF made in the browser (recommended)** | As above | Reuses tested code and suits small home servers. The tab must stay open while the PDF is made. |
| B. PDF made on the server | Run a hidden browser in the container | Can work unattended, but makes the container much larger and needs more memory. |
| C. Command-line tool | A command that takes a gallery link | Quickest to build, but no browsing, and it does not lead towards step 2's review page. |

The user chose a self-hosted server whose own page pulls from the gallery and pushes to the device. A is the smallest version of that. If unattended sending is wanted later, B can be added behind the same page.

## My calls, open to correction

- It lives in this repository under `companion/`, because it reuses the PDF code. It has its own Docker image and does not ship with the main site.
- Data is one SQLite file plus the stored project data, all in one Docker volume.
- The gallery address is a setting, so people who host their own PDF Architect can point at it.
- The name "companion" is a placeholder.
- One reMarkable account and one password per server.

## Checking it works

- **Automated:** `rmapi-js` includes a pretend reMarkable account for tests. We use it for pairing, sending, refused tokens, lost connections and clashes with another device, and check that everything already in the account is unchanged.
- **Same PDF:** a gallery sample made by the companion must match the app's export page for page.
- **Real tablet:** on the Paper Pro Move, first a two-page PDF, then Daylight 2027. Check that links work, that existing documents are untouched, and note how long each step takes.

### Result on a real tablet (2026-12-29, Paper Pro Move)

Two 2-page PDFs and a 39-page planner (0.6 MB) were sent through the add-only module. All appeared, every page showed and links worked. Each took 8.5 to 10.1 seconds, reading it back from the account included. The library records every PDF as one page; the tablet corrected that itself.

## Open risks

- The reMarkable cloud access is unofficial and broke briefly in May 2026. It could break again at any time.
- `rmapi-js` 15 is new and little used. The add-only module keeps it replaceable.
- reMarkable's terms on this kind of access have not been confirmed. They must be checked before anyone is charged for a hosted version.
- We have not measured the largest upload reMarkable accepts, or how long Daylight takes to upload.

## Built and tested on the tablet (2026-12-29)

The whole path works in a browser with a stand-in for reMarkable's cloud. The live Daylight 2027 for Paper
Pro Move opened in 3.7 s; making its PDF (1,203 pages, 46.3 MB) and handing it over took 15.8 s on a busy
computer.

On the Paper Pro Move, sent from the Docker image: a one-page chess score sheet took 2.9 s and Daylight 2027
(1,203 pages) 28.8 s, from pressing Send to reMarkable having it, making the PDF included. Daylight showed on
the tablet within about a minute. Pages showed and links worked in both. That existing documents stay
untouched is proven against the stand-in cloud; it was not separately checked on the tablet.
