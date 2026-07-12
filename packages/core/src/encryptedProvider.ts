import * as Y from 'yjs'
import { xchacha20poly1305 } from '@noble/ciphers/chacha'
import { bytesToHex } from '@noble/hashes/utils'
import type { SyncProvider, DocHandle, DocumentId, ProviderDocState } from './syncProvider.js'
import { perDocKey } from './workspaceKey.js'

/**
 * EncryptedSyncProvider — the self-built E2EE SyncProvider (chosen over secsync for the
 * MVP: lower risk, ship-able, single-user-multi-device doesn't need secsync's roster /
 * awareness / snapshot machinery — design §8 fallback path).
 *
 * It owns ONLY the crypto + Yjs binding; the network is a swappable `SyncTransport`:
 *   - `InProcessTransport` (here)         — synchronous, for tests; carries ciphertext
 *                                            so tests can assert the relay sees no plaintext.
 *   - a WebSocket transport (apps/relay)  — the real, deployable relay.
 *
 * Each local Yjs update is sealed as `nonce(24) ‖ XChaCha20-Poly1305(Kdoc, update)` and
 * published to the doc's room; incoming frames are decrypted and `applyUpdate`d. Yjs CRDT
 * gives automatic convergence (no LWW). The relay only ever sees ciphertext + docId.
 */

const FRAME_NONCE_LEN = 24
/** Yjs update origin for frames applied FROM the relay/transport. Consumers (e.g. the note window)
 *  compare against it to tell a remote merge from a local edit. */
export const RELAY_ORIGIN = Symbol('stickynote.encrypted.relay')
// Grace before a re-seed snapshot fires after (re)connect. The delay is load-bearing: it lets the
// relay's replay of OTHER devices' state merge into this doc FIRST, so the compacting snapshot
// reflects the MERGED state and can never drop a peer's concurrent edits from the relay's catch-up
// log (cross-model review P1). Overridable per provider for fast tests.
const DEFAULT_RESEED_GRACE_MS = 800

function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n)
  globalThis.crypto.getRandomValues(b)
  return b
}
function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/** Seal a Yjs update: `nonce(24) ‖ AEAD(Kdoc, nonce, update)`. */
export function encryptFrame(key: Uint8Array, update: Uint8Array): Uint8Array {
  const nonce = randomBytes(FRAME_NONCE_LEN)
  return concat(nonce, xchacha20poly1305(key, nonce).encrypt(update))
}
/** Open a frame; throws (AEAD) if the key is wrong or the frame was tampered. */
export function decryptFrame(key: Uint8Array, frame: Uint8Array): Uint8Array {
  const nonce = frame.subarray(0, FRAME_NONCE_LEN)
  const ciphertext = frame.subarray(FRAME_NONCE_LEN)
  return xchacha20poly1305(key, nonce).decrypt(ciphertext)
}

/**
 * The network seam behind the provider. Frames and blobs are OPAQUE ciphertext — a
 * transport (in-process or WebSocket relay) never derives a key or reads content.
 */
export interface SyncTransport {
  /** Join a doc's room: replays existing frames to `onFrame`, then streams new ones. Returns unsubscribe. */
  subscribe(docId: DocumentId, onFrame: (frame: Uint8Array) => void): () => void
  /**
   * Append a frame to the room log and fan it out to every subscriber EXCEPT `from` (echo guard).
   * `opts.snapshot` marks a full-state frame that SUPERSEDES the room's prior log (compaction) —
   * the relay/transport keeps only it, bounding log growth and replay cost.
   */
  publish(docId: DocumentId, frame: Uint8Array, from: (frame: Uint8Array) => void, opts?: { snapshot?: boolean }): void
  putBlob(blobId: string, ciphertext: Uint8Array): Promise<void>
  getBlob(blobId: string): Promise<Uint8Array | null>
  hasBlob(blobId: string): Promise<boolean>
  /**
   * Register a callback fired after every (re)connect, so an open doc can re-seed a full-state
   * snapshot — this heals a frame lost to a half-dead socket and seeds a freshly-restarted relay.
   * Optional: in-process transports never disconnect, so they may omit it. Returns unregister.
   */
  onReconnect?(cb: () => void): () => void
}

/** Synchronous in-process transport for tests/dev — a per-doc append-only ciphertext log + blob map. */
export class InProcessTransport implements SyncTransport {
  private readonly channels = new Map<DocumentId, { log: Uint8Array[]; subs: Set<(f: Uint8Array) => void> }>()
  private readonly blobs = new Map<string, Uint8Array>()

  private channel(docId: DocumentId): { log: Uint8Array[]; subs: Set<(f: Uint8Array) => void> } {
    let ch = this.channels.get(docId)
    if (!ch) {
      ch = { log: [], subs: new Set() }
      this.channels.set(docId, ch)
    }
    return ch
  }

  subscribe(docId: DocumentId, onFrame: (frame: Uint8Array) => void): () => void {
    const ch = this.channel(docId)
    for (const f of ch.log) onFrame(f) // replay history to the newcomer
    ch.subs.add(onFrame)
    return () => ch.subs.delete(onFrame)
  }

  publish(docId: DocumentId, frame: Uint8Array, from: (f: Uint8Array) => void, opts?: { snapshot?: boolean }): void {
    const ch = this.channel(docId)
    if (opts?.snapshot) ch.log = [frame] // a snapshot supersedes the log (parity with the relay)
    else ch.log.push(frame)
    for (const sub of ch.subs) if (sub !== from) sub(frame)
  }

  async putBlob(blobId: string, ciphertext: Uint8Array): Promise<void> {
    this.blobs.set(blobId, ciphertext)
  }
  async getBlob(blobId: string): Promise<Uint8Array | null> {
    return this.blobs.get(blobId) ?? null
  }
  async hasBlob(blobId: string): Promise<boolean> {
    return this.blobs.has(blobId)
  }

  /** Test introspection: the raw frames stored for a doc (assert they hold no plaintext). */
  framesFor(docId: DocumentId): readonly Uint8Array[] {
    return this.channel(docId).log
  }
}

class EncryptedDocHandle implements DocHandle {
  readonly ydoc = new Y.Doc()
  private readonly pending: Uint8Array[] = []
  private readonly unsubscribe: () => void
  private readonly reconnectUnsub: (() => void) | null
  private readonly onLocalUpdate: (update: Uint8Array, origin: unknown) => void
  private readonly apply: (frame: Uint8Array) => void
  // publish a compacting snapshot after this many local updates / bytes, to bound the room log and
  // the replay cost (audit B6/B21). A snapshot is a full-state frame that supersedes the log.
  private opsSincePublish = 0
  private bytesSincePublish = 0
  private reseedTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    readonly documentId: DocumentId,
    private readonly transport: SyncTransport,
    private readonly key: Uint8Array,
    private readonly rosterEpochAtOpen: number,
    initialState: Uint8Array | undefined,
    private readonly snapshotEveryOps: number,
    private readonly snapshotEveryBytes: number,
    private readonly reseedGraceMs: number,
    pendingChanges: readonly Uint8Array[] | undefined,
  ) {
    if (initialState) Y.applyUpdateV2(this.ydoc, initialState)

    this.apply = (frame: Uint8Array): void => {
      let update: Uint8Array
      try {
        update = decryptFrame(this.key, frame)
      } catch {
        return // undecryptable (wrong workspace key / tampered frame) — skip, never crash sync
      }
      try {
        Y.applyUpdate(this.ydoc, update, RELAY_ORIGIN)
      } catch (e) {
        // a decryptable-but-malformed update must not poison the doc or kill the subscription — it
        // would otherwise re-throw on every reconnect replay, wedging sync for the room (audit B19).
        console.error('[sync] skipped a malformed update:', e)
      }
    }
    this.unsubscribe = this.transport.subscribe(documentId, this.apply)

    this.onLocalUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === RELAY_ORIGIN) return // relayed echo — do not re-publish (loop guard)
      this.pending.push(update)
      this.transport.publish(documentId, encryptFrame(this.key, update), this.apply)
      this.opsSincePublish += 1
      this.bytesSincePublish += update.length
      if (this.opsSincePublish >= this.snapshotEveryOps || this.bytesSincePublish >= this.snapshotEveryBytes) {
        this.publishSnapshot()
      }
    }
    this.ydoc.on('update', this.onLocalUpdate)

    // Resume persisted-but-unacked local updates: applying them AFTER the update hook is wired
    // re-publishes them to the relay (Yjs no-ops an already-present update, so this is safe). Without
    // this, opts.providerState.pendingChanges was silently dropped on re-open (audit B34).
    if (pendingChanges) {
      for (const u of pendingChanges) {
        try {
          Y.applyUpdate(this.ydoc, u)
        } catch (e) {
          console.error('[sync] bad pendingChange skipped:', e)
        }
      }
    }

    // Re-seed a full-state snapshot after a GRACE delay on open and on every (re)connect. Deferring
    // (rather than snapshotting synchronously in onopen) lets the relay's replay of other devices'
    // state merge in FIRST, so the compacting snapshot reflects the MERGED state — it can't drop a
    // peer's concurrent edits from the relay's catch-up log (review P1). It also heals a frame lost
    // to a half-dead socket (audit B4) and re-seeds a relay that restarted empty. In-process
    // transports never disconnect and omit onReconnect; the constructor schedule still seeds them.
    this.reconnectUnsub = this.transport.onReconnect?.(() => this.scheduleReseed()) ?? null
    this.scheduleReseed()
  }

  /** (Re)arm the deferred re-seed snapshot; a later reconnect resets the grace window. */
  private scheduleReseed(): void {
    if (this.reseedTimer) clearTimeout(this.reseedTimer)
    this.reseedTimer = setTimeout(() => {
      this.reseedTimer = null
      this.publishSnapshot()
    }, this.reseedGraceMs)
  }

  /** An empty Y.Doc serializes to a 2-byte update; anything longer carries real content. */
  private hasContent(): boolean {
    return Y.encodeStateAsUpdate(this.ydoc).length > 2
  }

  /** Publish a full-state snapshot (supersedes the room log). No-op for an empty doc. */
  private publishSnapshot(): void {
    if (!this.hasContent()) return
    const full = Y.encodeStateAsUpdate(this.ydoc)
    this.transport.publish(this.documentId, encryptFrame(this.key, full), this.apply, { snapshot: true })
    this.opsSincePublish = 0
    this.bytesSincePublish = 0
    this.pending.length = 0 // the snapshot subsumes every prior local update (bounds pending — audit B20)
  }

  flushPending(): Uint8Array[] {
    return this.pending.splice(0, this.pending.length)
  }

  exportState(): ProviderDocState {
    return {
      documentId: this.documentId,
      cursor: new Uint8Array(0), // opaque; the room log replays (bounded) history on re-open
      activeSnapshotId: null,
      pendingChanges: [...this.pending],
      rosterEpoch: this.rosterEpochAtOpen,
    }
  }

  async close(): Promise<void> {
    if (this.reseedTimer) {
      clearTimeout(this.reseedTimer)
      this.reseedTimer = null
    }
    this.reconnectUnsub?.()
    this.ydoc.off('update', this.onLocalUpdate)
    this.unsubscribe()
  }
}

export interface EncryptedProviderOpts {
  transport: SyncTransport
  /** workspace Group Key `Gk` (32B) shared by all devices in this workspace. */
  workspaceKey: Uint8Array
  /** hex-encoded device public keys this device trusts (local roster gate). */
  authorizedSigners?: Iterable<string>
  rosterEpoch?: number
  /** publish a compacting snapshot after this many local updates (default 150). */
  snapshotEveryOps?: number
  /** ...or after this many local update bytes (default 128 KiB). */
  snapshotEveryBytes?: number
  /** grace before the deferred re-seed snapshot fires after (re)connect (default 800ms; tests lower it). */
  reseedGraceMs?: number
}

export class EncryptedSyncProvider implements SyncProvider {
  private readonly transport: SyncTransport
  private readonly workspaceKey: Uint8Array
  private readonly authorized: Set<string>
  private epoch: number
  private readonly snapshotEveryOps: number
  private readonly snapshotEveryBytes: number
  private readonly reseedGraceMs: number

  constructor(opts: EncryptedProviderOpts) {
    this.transport = opts.transport
    this.workspaceKey = opts.workspaceKey
    this.authorized = new Set(opts.authorizedSigners ?? [])
    this.epoch = opts.rosterEpoch ?? 1
    this.snapshotEveryOps = opts.snapshotEveryOps ?? 150
    this.snapshotEveryBytes = opts.snapshotEveryBytes ?? 128 * 1024
    this.reseedGraceMs = opts.reseedGraceMs ?? DEFAULT_RESEED_GRACE_MS
  }

  async openDoc(
    documentId: DocumentId,
    opts?: { initialState?: Uint8Array; providerState?: ProviderDocState },
  ): Promise<DocHandle> {
    return new EncryptedDocHandle(
      documentId,
      this.transport,
      perDocKey(this.workspaceKey, documentId),
      this.epoch,
      opts?.initialState,
      this.snapshotEveryOps,
      this.snapshotEveryBytes,
      this.reseedGraceMs,
      opts?.providerState?.pendingChanges,
    )
  }

  async putBlob(blobId: string, ciphertext: Uint8Array): Promise<void> {
    return this.transport.putBlob(blobId, ciphertext)
  }
  async getBlob(blobId: string): Promise<Uint8Array | null> {
    return this.transport.getBlob(blobId)
  }
  async hasBlob(blobId: string): Promise<boolean> {
    return this.transport.hasBlob(blobId)
  }

  isAuthorizedSigner(signerPublicKey: Uint8Array): boolean {
    return this.authorized.has(bytesToHex(signerPublicKey))
  }

  rosterEpoch(): number {
    return this.epoch
  }

  /** Dev/test helper: simulate a roster change (device add/revoke) bumping the epoch. */
  rotateRoster(authorizedSigners: Iterable<string>): void {
    this.authorized.clear()
    for (const s of authorizedSigners) this.authorized.add(s)
    this.epoch += 1
  }

  async close(): Promise<void> {
    // no shared resources owned by the provider; the transport outlives it
  }
}
