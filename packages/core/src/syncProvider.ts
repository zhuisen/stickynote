import type * as Y from 'yjs'

/**
 * SyncProvider — the single seam that touches secsync (review HIGH-2).
 *
 * Codex/Claude both flagged that a thin `openDoc/putBlob/getBlob` interface does
 * NOT isolate secsync: secsync's real surface is Document / Snapshot / Update /
 * clock / proof / pending-cursor / authorized-roster. If those concepts leak into
 * the app layer, swapping secsync for a self-built Yjs-on-VPS provider later means
 * rewriting business code.
 *
 * So the provider OWNS its per-document sync state as an OPAQUE blob. The business
 * layer persists `ProviderDocState` as-is (into SQLite) and never interprets it.
 * Two providers ship: a real SecsyncProvider (later) and a LoopbackProvider for
 * tests/dev — both pass the same provider compliance test suite.
 */

export type DocumentId = string

/** Opaque, provider-owned per-document sync state. App layer stores it verbatim. */
export interface ProviderDocState {
  readonly documentId: DocumentId
  /** server version / clock cursor — opaque bytes, provider-defined */
  readonly cursor: Uint8Array
  readonly activeSnapshotId: string | null
  /** local updates produced but not yet acknowledged by the relay (opaque) */
  readonly pendingChanges: readonly Uint8Array[]
  /** device-roster version this state assumes (rotation invalidates older states) */
  readonly rosterEpoch: number
}

export interface DocHandle {
  readonly documentId: DocumentId
  readonly ydoc: Y.Doc
  /** Drain local update bytes generated since open (for persistence / observability). */
  flushPending(): Uint8Array[]
  /** Current opaque sync state for this doc, to persist. */
  exportState(): ProviderDocState
  close(): Promise<void>
}

export interface BlobStore {
  /** Upload ciphertext under its content-addressed id. Relay only ever sees ciphertext. */
  putBlob(blobId: string, ciphertext: Uint8Array): Promise<void>
  getBlob(blobId: string): Promise<Uint8Array | null>
  hasBlob(blobId: string): Promise<boolean>
}

export interface SyncProvider extends BlobStore {
  /** Open (or create) a synced document; optionally seed it with persisted state. */
  openDoc(
    documentId: DocumentId,
    opts?: { initialState?: Uint8Array; providerState?: ProviderDocState },
  ): Promise<DocHandle>

  /**
   * Verify a remote frame's signer against the LOCAL e2ee device roster BEFORE
   * applying it. Codex HIGH: never trust the relay's `hasAccess` alone — a
   * malicious relay can still feed frames from an unauthorized signer.
   */
  isAuthorizedSigner(signerPublicKey: Uint8Array): boolean

  /** Current local device-roster version. Rotation (device add/revoke) bumps it. */
  rosterEpoch(): number

  close(): Promise<void>
}
