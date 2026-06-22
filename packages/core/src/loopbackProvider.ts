import * as Y from 'yjs'
import type {
  SyncProvider,
  DocHandle,
  DocumentId,
  ProviderDocState,
} from './syncProvider.js'

/**
 * LoopbackSyncProvider — an in-memory reference implementation of SyncProvider.
 *
 * It is the dev/test stand-in for the future SecsyncProvider and, crucially, the
 * thing the provider compliance suite runs against. Multiple provider instances
 * sharing one `InMemoryRelay` model several DEVICES syncing the same documents.
 * There is no encryption here (that's secsync's job); this validates that the
 * SyncProvider seam (review HIGH-2) is rich enough to drive end-to-end multi-device
 * convergence + blob exchange + opaque state persistence + a roster gate.
 */

const RELAY_ORIGIN = Symbol('stickynote.loopback.relay')

interface DocChannel {
  log: Uint8Array[]
  subscribers: Set<(update: Uint8Array) => void>
}

/** Shared "server": holds the per-document update log and the blob store. */
export class InMemoryRelay {
  readonly channels = new Map<DocumentId, DocChannel>()
  readonly blobs = new Map<string, Uint8Array>()

  private channel(documentId: DocumentId): DocChannel {
    let ch = this.channels.get(documentId)
    if (!ch) {
      ch = { log: [], subscribers: new Set() }
      this.channels.set(documentId, ch)
    }
    return ch
  }

  subscribe(documentId: DocumentId, onUpdate: (u: Uint8Array) => void): () => void {
    const ch = this.channel(documentId)
    for (const u of ch.log) onUpdate(u) // replay history to the newcomer
    ch.subscribers.add(onUpdate)
    return () => ch.subscribers.delete(onUpdate)
  }

  publish(documentId: DocumentId, update: Uint8Array, from: (u: Uint8Array) => void): void {
    const ch = this.channel(documentId)
    ch.log.push(update)
    for (const sub of ch.subscribers) if (sub !== from) sub(update)
  }

  logLength(documentId: DocumentId): number {
    return this.channels.get(documentId)?.log.length ?? 0
  }
}

class LoopbackDocHandle implements DocHandle {
  readonly ydoc = new Y.Doc()
  private readonly pending: Uint8Array[] = []
  private readonly unsubscribe: () => void
  private readonly onLocalUpdate: (update: Uint8Array, origin: unknown) => void
  private rosterEpochAtOpen: number

  constructor(
    readonly documentId: DocumentId,
    private readonly relay: InMemoryRelay,
    rosterEpoch: number,
    initialState?: Uint8Array,
  ) {
    this.rosterEpochAtOpen = rosterEpoch
    if (initialState) Y.applyUpdateV2(this.ydoc, initialState)

    const apply = (u: Uint8Array): void => Y.applyUpdate(this.ydoc, u, RELAY_ORIGIN)
    this.unsubscribe = this.relay.subscribe(documentId, apply)

    this.onLocalUpdate = (update: Uint8Array, origin: unknown): void => {
      if (origin === RELAY_ORIGIN) return // relayed echo — do not re-publish (loop guard)
      this.pending.push(update)
      this.relay.publish(documentId, update, apply)
    }
    this.ydoc.on('update', this.onLocalUpdate)
  }

  flushPending(): Uint8Array[] {
    const drained = this.pending.splice(0, this.pending.length)
    return drained
  }

  exportState(): ProviderDocState {
    const cursor = new Uint8Array(4)
    new DataView(cursor.buffer).setUint32(0, this.relay.logLength(this.documentId))
    return {
      documentId: this.documentId,
      cursor,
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

export interface LoopbackProviderOpts {
  relay: InMemoryRelay
  /** hex-encoded ED25519 public keys this device trusts (local e2ee roster). */
  authorizedSigners?: Iterable<string>
  rosterEpoch?: number
}

export class LoopbackSyncProvider implements SyncProvider {
  private readonly relay: InMemoryRelay
  private readonly authorized: Set<string>
  private epoch: number

  constructor(opts: LoopbackProviderOpts) {
    this.relay = opts.relay
    this.authorized = new Set(opts.authorizedSigners ?? [])
    this.epoch = opts.rosterEpoch ?? 1
  }

  async openDoc(
    documentId: DocumentId,
    opts?: { initialState?: Uint8Array; providerState?: ProviderDocState },
  ): Promise<DocHandle> {
    return new LoopbackDocHandle(documentId, this.relay, this.epoch, opts?.initialState)
  }

  async putBlob(blobId: string, ciphertext: Uint8Array): Promise<void> {
    this.relay.blobs.set(blobId, ciphertext)
  }

  async getBlob(blobId: string): Promise<Uint8Array | null> {
    return this.relay.blobs.get(blobId) ?? null
  }

  async hasBlob(blobId: string): Promise<boolean> {
    return this.relay.blobs.has(blobId)
  }

  isAuthorizedSigner(signerPublicKey: Uint8Array): boolean {
    return this.authorized.has(hex(signerPublicKey))
  }

  rosterEpoch(): number {
    return this.epoch
  }

  /** Test/dev helper: simulate a roster change (device add/revoke) bumping the epoch. */
  rotateRoster(authorizedSigners: Iterable<string>): void {
    this.authorized.clear()
    for (const s of authorizedSigners) this.authorized.add(s)
    this.epoch += 1
  }

  async close(): Promise<void> {
    // no global resources to release in the in-memory provider
  }
}

function hex(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += b.toString(16).padStart(2, '0')
  return s
}
