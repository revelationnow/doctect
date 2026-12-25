# Gallery View First

Date: 2026-12-24
Status: Approved by the user on 2026-12-24 ("Go ahead with your recommendations but after showing the viewer, show a
thin loading bar with a rough estimate of time so that the user is not lost when viewing it").
Follows: [Gallery Direct Open](2026-10-16-gallery-direct-open-design.md).

## Problem

"Open in editor" on a large gallery project (Daylight 2027: 5,694 nodes, 10,809 elements) takes about 20 s, and the
user sees only a checklist. Nearly all of it is storing the project in the browser. The project itself is in memory
about 2 s after the click.

## Approaches

1. **Speed up storage.** Measured on a prototype: 19.5 s to 15 s. Still a long blank wait. Skipped for now.
2. **Show the real editor before the project is stored.** Either every edit path must be blocked, where one missed
   path loses work, or edits must be queued against a project with no stored base.
3. **Show a separate view-only viewer while storing (chosen).** Nothing in it can edit, so nothing can be lost.

## Design

### Viewer

`OpeningProjectViewer` replaces the checklist once a gallery download is in memory and its save has started. It draws
pages with `ReadOnlyPagePreview` and offers previous/next page, theme (variant) choice, the pages' own links, and
Left/Right/Home keys. It follows the PDF's rules: page order is the PDF's, and an element whose internal link resolves to no page, or a grid
with no items, is not drawn. URL links open in a new tab, for http, https and mailto only. **Download PDF** exports the
variant on screen (added at the user's request, 2026-12-24). The page tree, Generator and other exports are absent
here; **Go to the editor** leads to them (see the last section).

It is used only when the estimate is over 3 s. A small project would only flash it. If the viewer cannot
draw the project, the checklist stays, exactly as today.

### Progress

Above the page: "Saving to this browser. You can edit in a moment.", a thin bar, and rough time left ("About 15
seconds left", "A few seconds left", "Almost ready", then "Taking a little longer than usual").

The save reports no progress, so the bar is a time estimate. It fills to 90% over the estimated time and then creeps
to 98%; it never claims to be finished. Estimate = 500 ms + records x rate, where records = nodes + elements across
variants. Opens of 1, 3, 6 and 9 themes gave a steady 1.05 ms per record. Each finished open measures this
machine's rate and averages it into a stored browser preference, so slower devices get honest estimates next time.

### Handover

The editor mounts under the viewer, as it does under the checklist. When it reports its first frame, the viewer lifts
and the editor moves to the page and theme last shown, if the user changed either.

### Failures

A failed save shows the existing "Couldn't open" screen. Recovery screens still take precedence. Leaving early behaves
as before: the project may or may not have been stored, and no edits existed.

### Also included

- **Time limit.** The storage worker fails any request after 30 s. Creating a project gets 120 s; every other request
  keeps 30 s.
- **Download size.** `/api/gallery/:id/state` is sent uncompressed (6.9 MB for Daylight against 0.45 MB gzipped). It is
  gzipped when the client accepts it.

## Unchanged

Forks, version history opens, pending imports, reopening saved projects, stored formats and commands.

## Plan

1. `services/pageLinks.ts`: page order and link resolution moved out of `pdfService`, shared. Existing PDF tests prove it.
2. `services/openingEstimate.ts`: record count, estimate, learned rate, bar position, wording. Unit tests.
3. Worker client: 120 s for `create-and-activate-project`. Fake-timer tests.
4. Server: gzip on the state route. Route tests for gzip, identity, and `Vary`.
5. `OpeningProjectViewer` and the gate, `EditorPage` and `ProjectEditor` handover. Component tests.
6. E2E on a project large enough to show the viewer. Before/after timing on a production build with Daylight.
7. Docs page "Open in editor", onboarding bundle, full test suite.

## Review focus

- Navigating in the viewer, then landing in the editor on that page, in page view.
- A malformed project that makes the viewer throw: checklist, not a blank app.
- Recovery, retry and unmount while the viewer is up.
- A theme that lacks a template for the current page.
- A save much slower than estimated: the bar never reaches the end or runs backwards.

## Result

Daylight 2027 (Paper Pro, three themes), production build, Chromium, local server, 2026-12-24.

| | before | after |
|---|---|---|
| click to seeing the planner | about 19.5 s | 1.0 s (five opens: 1.01 to 1.05 s) |
| click to the full editor | about 19.5 s | 19.2 to 19.8 s on desktop; 19.2 and 23.8 s in a phone-sized window |

- The local server answers at once. On the live site the download comes first; it is about fifteen times smaller now.
- The estimate read "About 15 seconds left" at 2 s and "Almost ready" at 18 s.
- The shared link rules gave the same target as the old PDF code for all 40,572 Daylight links and 180,000 random ones.

### PDF download from the viewer

The export runs on the page's main thread and yields every 40 ms, so pages still turn and the save keeps moving. It was
first unusable: 48 to 67 s, and it held the editor back to 54 to 74 s. 80% of any large export went on rescanning every
node for each piece of text. Indexing the references once and keeping each node's context cut the export of Daylight's
1,203 pages from 43.6 s to 6.7 s in the editor, and to 7.1 s in the viewer during a save. The editor then opened at
20.2 s, and 25.3 s in a phone-sized window.

### The editor before the save is done

Added at the user's request (2026-12-24): when the wait is expected to pass 5 s, or does, **Go to the editor** replaces the
viewer with the editor itself, under the same progress bar and view only. The alternative, an editable editor whose edits
are added after the save, was offered and not chosen: closing the tab early would lose them.

- `ViewOnlyProjectEditor` runs the in-memory editor on the downloaded project. `viewOnlyModel` passes on viewing actions
  only (pages, templates, variants, zoom, grid, PDF export); every other action does nothing, including ones added later.
  Locking the state alone would not do: some edits change the project in place.
- `ViewOnlyContext` hides or dims the edit controls. The pan tool stays on. Switched-off groups keep their place, so
  nothing jumps when editing unlocks. "Export as template" is off too: its dialog would vanish at the handover.
- The page, variant and template view carry over to the full editor. Zoom and opened tree branches do not.

## Viewer first for every open (2026-12-25)

At the user's request the viewer is now where every gallery project opens, not a stopgap for large ones. This
replaces what is said above about the 3 s limit, "Go to the editor" and the viewer lifting by itself.

- `ProjectViewer` (was `OpeningProjectViewer`) shows every gallery open, small ones included, and stays when the
  editor is ready. **Edit** leaves it. Before the editor is ready, Edit opens the view-only editor, which hands over by
  itself, since whoever is there asked to edit; its **View** button goes back to the pages.
- **View** in the editor's header (first in the phone's ⋯ menu) shows any open project in the same viewer, with
  its live content, on the page on screen. The editor stays mounted, inert, underneath. Edit returns, and moves the
  editor only if the page or variant was changed. On touch, the back gesture also returns.
- An older version opened from a listing's history arrives as a pending import; the editor then starts in its viewer.
  Forks, reloads and projects already in the browser go straight to the editor.
- A project the viewer cannot draw keeps the checklist, which lifts by itself.
- The wait is described in the reader's terms: rotating light phrases (`WaitingPhrase`, hidden from screen readers),
  the time left, and one plain line saying what they can do. "Saving" is not mentioned. The block keeps its height when
  the editor is ready, so the page does not move.
- The gallery's "Open in editor" buttons read **Open**.
