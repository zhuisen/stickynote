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
const RELAY_ORIGIN = Symbol('stickynote.encrypted.relay')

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
  /** Append a frame to the room log and fan it out to every subscriber EXCEPT `from` (echo guard). */
  publish(docId: DocumentId, frame: Uint8Array, from: (frame: Uint8Array) => void): void
  putBlob(blobId: string, ciphertext: Uint8Array): Promise<void>
  getBlob(blobId: string): Promise<Uint8Array | null>
  hasBlob(blobId: string): Promise<boolean>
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

  publish(docId: DocumentId, frame: Uint8Array, from: (f: Uint8Array) => void): void {
    const ch = this.channel(docId)
    ch.log.push(frame)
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
  private readonly onLocalUpdate: (update: Uint8Array, origin: unknown) => void
  private readonly apply: (frame: Uint8Array) => void

  constructor(
    readonly documentId: DocumentId,
    private readonly transport: SyncTransport,
    private readonly key: Uint8Array,
    private readonly rosterEpochAtOpen: number,
    initialState?: Uint8Array,
  ) {
    if (initialState) Y.applyUpdateV2(this.ydoc, initialState)

    this.apply = (frame: Uint8Array): void => {
      let update: Uint8Array
      try {
        update = decryptFrame(this.key, frame)
      } catch {
        return // undecryptable (wrong workspace key / tampered frame) — skip, never crash sync
      }
      Y.applyUpdate(this.ydoc, update, RELAY_ORIGIN)
    }
    this.unsubscribe = this.transport.subscribe(documentId, this.apply)

    this.onLocalUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === RELAY_ORIGIN) return // relayed echo — do not re-publish (loop guard)
      this.pending.push(update)
      this.transport.publish(documentId, encryptFrame(this.key, update), this.apply)
    }
    this.ydoc.on('update', this.onLocalUpdate)
  }

  flushPending(): Uint8Array[] {
    return this.pending.splice(0, this.pending.length)
  }

  exportState(): ProviderDocState {
    return {
      documentId: this.documentId,
      cursor: new Uint8Array(0), // opaque; the room log replays full history on re-open
      activeSnapshotId: null,
      pendingChanges: [...this.pending],
      rosterEpoch: this.rosterEpochAtOpen,
    }
  }

  async close(): Promise<void> {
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
}

export class EncryptedSyncProvider implements SyncProvider {
  private readonly transport: SyncTransport
  private readonly workspaceKey: Uint8Array
  private readonly authorized: Set<string>
  private epoch: number

  constructor(opts: EncryptedProviderOpts) {
    this.transport = opts.transport
    this.workspaceKey = opts.workspaceKey
    this.authorized = new Set(opts.authorizedSigners ?? [])
    this.epoch = opts.rosterEpoch ?? 1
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
