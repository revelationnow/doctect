# Fast Open and Close

Date: 2026-10-15
Status: Approach approved by the user on 2026-10-15 ("Go ahead with 1 and 2").
Follows: [Trusted Import](2026-10-14-trusted-import-design.md).

## Problem

After Trusted Import shipped, the live site (doctect.app, desktop Chromium) still takes 6.8s to open the
2026 Planner gallery project in the editor and 9.2s to close it with "Close without Saving". A phone is several
times slower. Worker request timings on the same code (local dev build, desktop):

| step | time |
|---|---|
| gallery: workspace bootstrap | 0.7s |
| `stage-import` | 1.2s |
| navigate + editor workspace bootstrap | 0.35s |
| `consume-import` | 2.7s |
| `open-project` | 0.3s |
| editor mount | 0.5s |
| `close-project` ("Close without Saving") | 9.3s |

- **Close re-verifies the project it deletes.** `prepareWorkspaceMutation` reconstructs the closing project
  through the metered codec (`reconstructProjectWork`) and re-proves its birth digests (`verifyProjectBirth`),
  and the compare-and-swap seal compares every captured project row through metered frames. The records are
  deleted by the same commit; only the project's identity and authority (header and preferences rows) matter.
- **Every workspace command re-validates every ancillary row.** `validateCapture` runs twice per command
  (before the write and in post-write verification). For each stored pending import and each custom preset it
  runs the full content validation (migrated-state check, pending-import or preset traversal: canonical checks,
  clones, `validateAppState`, the project loader) and then the descriptor digest check. A user with saved
  presets pays this on every open, close, activate and save of a preset.
- **Consume hashes the same content three times.** The descriptor check computes the canonical text of the
  pending import twice (inside the record envelope and on its own), and `consumedImportDigest` computes it a
  third time, although it equals the descriptor's `pendingImportDigest` that was just checked.

## Decision

The worker's own commit (`commitWorkspace`, the `trusted` path) changes as follows. Recovery, inspection,
retry and restart keep the full metered path, as in Trusted Import.

1. **Fast close.** For `close-project` on the trusted path, `prepareWorkspaceMutation` keeps every identity
   and authority check (member, incarnation, header and preferences authority, successor rules) and no longer
   reconstructs the closing project or re-proves its birth. `commitWorkspace` seals with the native project-row
   compare (`nativeProjectCompare`, the byte-identical twin Trusted Document Replace uses), so a concurrent
   change to any captured row is still refused.
2. **Digest-proved ancillary rows.** On the trusted path `validateCapture` proves each stored pending import and
   preset that this commit did not write by its manifest descriptor, computed natively (record digest over the
   envelope text, and for imports the `pendingImportDigest`), after the cheap shape checks (exact fields, id,
   position, warnings list, attempt provenance). It no longer re-runs the content validation. The manifest is
   validated against its receipts as before; a row whose content differs from what its descriptor digests is
   refused (`Preset descriptor mismatch` / `Import descriptor mismatch`). A pending import's content is still
   validated once when it is consumed: `addProject` validates the project built from it, as before.
   New preset descriptors (save-custom-preset) use the same native twin.
3. **One canonical text per pending import.** The native import descriptor computes the pending import's
   canonical text once and reuses it inside the record envelope text; the consume digest reuses the verified
   descriptor's `pendingImportDigest` instead of hashing the pending import again.

4. **One read transaction for the prepare capture.** `commitWorkspace` captures the rows it prepares from with
   `captureWorkspaceRowsAtomic` (one readonly transaction, `getAll` per selection), as Trusted Document Replace
   does, instead of one connection and transaction per row. The seal still re-reads and compares every captured
   row in its readwrite transaction.
5. **Reuse an unchanged project's reconstruction.** The repository keeps, per project, the last trusted read's
   reconstruction and a copy of the records it was built from. A later trusted read whose records are
   value-identical (`sameRecords`: plain objects and arrays, same own keys, primitives by `Object.is`; any other
   value never matches) returns a copy of it instead of reconstructing again. Any difference, including a row
   changed outside a commit with the header and preferences rows intact, reconstructs and validates in full. The
   fold-record check runs on every read. On the Planner the comparison costs about 10ms against about 270ms for
   a reconstruction. Every trusted read drops entries for projects that are no longer members (or whose
   incarnation or storage generation changed), so a closed project's copies are not retained.

## Targets

| 2026 Planner, desktop | before | target |
|---|---|---|
| close without saving, live-equivalent dev build | 9.3s | ≤ 1s |
| click → editor, live-equivalent dev build | 7.0s | ≤ 5s |
| Node bench `close-project` | 21.7s | ≤ 3s |
| Node bench `consume-import` | 2.9s | ≤ 2s |

## Tests

- Trusted and metered preparation of `close-project`, `consume-import` (beside a kept import and with a saved
  preset) and `save-custom-preset` produce identical manifests, rows and digests.
- The trusted close does not run `reconstructProjectWork` or `verifyProjectBirth`; a close whose header or
  preferences authority changed is still refused; a captured project row changed between capture and seal is
  still refused (native compare).
- A stored preset or pending import whose content was changed (descriptor intact) is refused on the trusted path
  with the descriptor-mismatch message; a trusted command with stored presets does not call the metered preset
  content checks.
- The native preset descriptor and the spliced import envelope text equal their metered frames byte for byte.
- An unchanged project is reconstructed once across trusted reads; a saved edit reconstructs only the edited project
  and the read equals the metered read; a row changed outside a commit is reconstructed again (and a coupled
  revalidation over it still fails); returned projects are copies.
- Existing workspace transaction, evidence and e2e tests pass unchanged.

## Unchanged

The integrity posture of stored presets and pending imports on the worker's own commit is tamper-evident, not
tamper-proof: the manifest, its descriptors and the receipt chain are unkeyed digests, as before. A row rewritten
together with a recomputed descriptor, coreDigest and receipts is no longer refused by a content check on every
command; a pending import is still fully validated when consumed, and recovery and inspection still validate
content.


- Stored formats, digests, manifests, receipts and proofs.
- The metered path (`trusted` undefined): recovery, inspection, retry, restart.
- Stage validation of new input; consume's validation of the project it creates.

## Result

2026 Planner, local dev build, desktop Chromium (median of runs):

| step | before | after |
|---|---|---|
| close without saving | 9.3s | 1.5s |
| click → editor | 7.0s | 5.6s |
| `consume-import` | 2.7s | 2.1s |
| trusted read after consume | 285ms | 75ms |

Close meets its target in the Node bench only in CPU terms: its JavaScript work is about 1.5s, while
fake-indexeddb's per-row cost keeps the bench near 13s; the browser close is 1.5s. Open misses its 5s target by
about 0.6s. What remains is the gallery's own workspace bootstrap and `stage-import` (about 1.9s together),
`consume-import`'s validation of the new project, birth digests and read-back compare (about 0.75s of CPU), and
IndexedDB time. Removing the stage/consume round trip (the gallery creating the project directly) is the next
step and is out of scope here.

Unit suite green except the onboarding bundle (regenerated last); Chromium e2e 53 passed, 2 skipped.

## Bulk project delete (2026-12-25)

Closing Daylight 2027 (5,993 rows) still took 7.5 to 10.2 s, about half of it deleting rows one by one. On the
worker's own commit:

- A removed project's rows are deleted with one range delete per store. The compare in the same transaction still
  refuses unless each range holds exactly the captured rows, so a concurrent change is refused and nothing else is
  deleted. Trusted Document Replace uses the same seal and gets the same change.
- The seal reads each project range with `getAll` instead of a cursor, and accepts value-identical rows
  (`sameValue`) without building their texts. A row that differs is still refused by its text.
- `workspaceCommandCapture` groups the captured rows natively. Recovery, inspection and retry keep the metered path.

One consequence: a closing project's row that no longer has a valid record shape, but has not changed since the
capture, no longer blocks the close that deletes it.

Production build, desktop Chromium, two runs each: 10.2 and 7.5 s before, 1.9 and 1.9 s after.
