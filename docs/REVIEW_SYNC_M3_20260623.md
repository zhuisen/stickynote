# M3 Sync Wiring — cross-model review + fixes (2026-06-23)

Review = `omc ask codex` + 3 Claude reviewers (sync-loops / migration-dataloss / sticky-rebind-e2ee), synthesized by Opus. Both models independently converged on the top data-loss blocker. Full triage in the workflow transcript.

## Architecture (method A)
Synced CRDT **index doc** holds SHARED metadata (title/color/createdAt/updatedAt/deleted); the local JSON **manifest** keeps DEVICE-LOCAL view state (geometry/open/collapsed/onTop/translucent/fontPx). Per-note CONTENT syncs via `EncryptedSyncProvider` (per-doc XChaCha20-Poly1305 frames) over the dumb zero-knowledge relay. Sync is ADDITIVE — off ⇒ unchanged app.

## Fixed (this batch)
| ID | Issue | Fix |
|---|---|---|
| **P0-1** | `sharedMetaPatch` wrote `deleted:false` → re-seeding **resurrects** a remotely-deleted note (higher Yjs clock wins LWW) | `sharedMetaPatch` no longer writes `deleted`; `upsertNoteMeta` made **grow-only** for `deleted` (true never → false). Regression test `tombstone.test.ts`. |
| **P0-2** | Offline tombstone in persisted `sync-index` never re-published after restart (constructor `initialState` applies pre-publish-hook) | `startIndexSync` opens with NO initialState, then `applyUpdateV2(persisted)` AFTER open so it **publishes** (flushes offline deltas). |
| **P0-3** | `sync-index.bin` fixed path → switching workspace key loads workspace A's index into B (corruption) | Rust `load/save_sync_index(name)` → file partitioned by `syncIndexDocId()` (= `index-<fingerprint>`). |
| **P1-1** | `removeNote`/`removeNoteLocal` unlink the content file even if `saveManifest` failed (ghost note / content loss) | Save manifest WITHOUT the note first; only commit removal + `deleteNoteFile` if that write persisted; else abort (reconcile retries). |
| **P1-2** | reconcile rolled local title/color back to a STALE remote tuple | Pull from index only when `meta.updatedAt > m.updatedAt`; adopt title+color together. |
| **P1-5** | seed loop raced a half-run reconcile; `await reconcileFromIndex()` returned early | Attach the index `update` listener AFTER seeding; the post-seed reconcile is the single authoritative first run. |
| **P1-6** | config change leaked the old `indexDoc` update listener (orphan Y.Doc retained) | Named `indexUpdateListener`; `indexDoc.off(...)` before restart. |
| **P1-7** | welcome note created before first reconcile → spurious welcome propagated to all devices | Reconcile first; auto-welcome ONLY on a fresh, NON-synced install. |
| **P1-9** | sticky `app:quit` tore down the transport without closing `syncHandle` first | `await syncHandle?.close()` before `teardownSync()`. |

## Deferred (noted follow-ups — NOT data-integrity blockers)
- **P1-3 / P1-4 — cross-device image blobs**: images currently store LOCALLY only (`putBlob` → disk), so the CRDT image ref syncs but the ciphertext never reaches other devices → broken images cross-device. Wiring = sticky `insertImage` also uploads to the provider; on load, local miss → relay fetch → `verifyBlobId` → cache; refresh `blobCache` on new blobIds; + `WebSocketTransport` getBlob drain/timeout on close and a putBlob offline outbox. **Text + metadata sync works without it.**
- **P1-8 (republish-on-open)**: each window open re-publishes the full doc to the relay (flushes offline edits — kept for data integrity). Relay log growth is the cost; the design's snapshot compaction is the future fix (relay log is in-memory for MVP). The minor "save-listener bound late in boot" gap is covered by the on-close save.
- **P1-10 — weak passphrase KDF**: `deriveWorkspaceKey` is HKDF (fast). Recommend a RANDOM 32-byte Gk shown as a recovery string; upgrade to argon2id before trusting human passphrases.
- **Relay external exposure**: relay runs on tomskill `:8787` but isn't exposed (needs security-group open + wss via caddy subdomain, or a Rust-side connection). Local testing uses `ws://127.0.0.1:8787`.

## Verdict (from the synthesis)
"Safe to keep ONLY after the three P0s land." → all three P0s + P1-1/P1-2/P1-5/P1-6/P1-7/P1-9 fixed; deferred items are non-blocking. M3 text+metadata sync is sound.
