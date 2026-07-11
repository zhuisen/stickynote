import type { SyncTransport } from './encryptedProvider.js'
import type { DocumentId } from './syncProvider.js'

/**
 * WebSocketTransport — the real, deployable `SyncTransport` for EncryptedSyncProvider.
 * Multiplexes any number of per-doc rooms over a single WebSocket to the relay. Uses the
 * GLOBAL `WebSocket` (present in the webview and in Node ≥ 22), so core stays free of a
 * `ws` client dependency. Frames and blobs on the wire are opaque ciphertext.
 *
 * Offline-tolerant: frames published while disconnected are buffered per room and flushed on
 * reconnect; on (re)subscribe the relay replays the room's (compacted) frame log. On every
 * reconnect it also fires the `onReconnect` callbacks, which re-seed a full-state snapshot per
 * doc — this heals any frame that was lost into a HALF-DEAD socket (a send() that "succeeded"
 * into a zombie connection before the OS surfaced the drop — audit B4). The relay is a dumb
 * cache+broadcast — never a key holder; the token is sent as an auth message, not in the URL.
 */

// minimal structural WebSocket type (avoids DOM-vs-Node lib clashes; both satisfy it)
interface WebSocketLike {
  readyState: number
  send(data: string): void
  close(): void
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: unknown) => void) | null
  onerror: ((ev: unknown) => void) | null
}
interface WebSocketCtor {
  new (url: string): WebSocketLike
}
const OPEN = 1
const MAX_BACKOFF_MS = 30000

function b64encode(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!)
  return btoa(bin)
}
function b64decode(s: string): Uint8Array {
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

interface Room {
  subs: Set<(f: Uint8Array) => void>
  // Frames published while offline, flushed on reconnect. ALWAYS re-sent as plain {t:'frame'}
  // (append), never as a compacting {t:'snapshot'} — at flush time this device hasn't yet merged
  // the relay's replay, so compacting here could drop a peer's edits (review P1). A full-state
  // snapshot buffered offline is still valid appended data; the deferred re-seed compacts later.
  outbox: Uint8Array[]
}

interface BlobWaiter {
  resolve: (v: Uint8Array | null) => void
  timer: ReturnType<typeof setTimeout>
}

export type WsStatus = 'connecting' | 'online' | 'offline'

export interface WsTransportOpts {
  /** relay base URL, e.g. wss://relay.example or ws://127.0.0.1:8787 */
  url: string
  /** shared relay/workspace token (gate; the relay still only ever sees ciphertext) */
  token?: string
  /** override the WebSocket constructor (tests/Node); defaults to the global WebSocket */
  WebSocketImpl?: WebSocketCtor
  /** base reconnect backoff in ms (default 1000); grows exponentially with jitter up to 30s */
  reconnectMs?: number
  /** connection status callback (for a UI indicator) */
  onStatus?: (s: WsStatus) => void
}

export class WebSocketTransport implements SyncTransport {
  private ws: WebSocketLike | null = null
  private readonly rooms = new Map<DocumentId, Room>()
  private closed = false
  private readonly WS: WebSocketCtor
  private readonly reconnectBaseMs: number
  private retries = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  // multiple getBlob(sameId) in flight all resolve together; each has its OWN timeout so a stale
  // one can never null out a concurrent/re-requested waiter (audit B18)
  private readonly blobReq = new Map<string, BlobWaiter[]>()
  private readonly blobOutbox: Array<{ blobId: string; b64: string }> = [] // putBlob buffered while offline
  private readonly reconnectCbs = new Set<() => void>()

  constructor(private readonly opts: WsTransportOpts) {
    this.WS = opts.WebSocketImpl ?? (globalThis as unknown as { WebSocket: WebSocketCtor }).WebSocket
    this.reconnectBaseMs = opts.reconnectMs ?? 1000
    this.connect()
  }

  private connect(): void {
    if (this.closed) return
    this.opts.onStatus?.('connecting')
    const ws = new this.WS(this.opts.url) // token is sent as an auth message, NOT in the URL (B24)
    this.ws = ws
    ws.onopen = (): void => {
      this.retries = 0
      this.opts.onStatus?.('online')
      if (this.opts.token) this.send({ t: 'auth', token: this.opts.token }) // authorize before anything else
      for (const [doc, room] of this.rooms) {
        this.send({ t: 'sub', doc })
        for (const f of room.outbox) this.send({ t: 'frame', doc, b64: b64encode(f) }) // append, never compact
        room.outbox.length = 0
      }
      for (const b of this.blobOutbox) this.send({ t: 'putBlob', blobId: b.blobId, b64: b.b64 }) // flush offline blobs
      this.blobOutbox.length = 0
      for (const id of this.blobReq.keys()) this.send({ t: 'getBlob', blobId: id }) // re-request after a reconnect
      for (const cb of this.reconnectCbs) cb() // re-seed full-state snapshots (heals half-dead-socket loss — B4)
    }
    ws.onmessage = (ev): void => {
      const raw = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer)
      let msg: { t: string; doc?: string; b64?: string; blobId?: string }
      try {
        msg = JSON.parse(raw)
      } catch {
        return
      }
      if (msg.t === 'frame' && msg.doc && msg.b64) {
        const room = this.rooms.get(msg.doc)
        if (room) {
          const f = b64decode(msg.b64)
          for (const s of room.subs) s(f)
        }
      } else if (msg.t === 'blob' && msg.blobId) {
        this.resolveBlob(msg.blobId, msg.b64 ? b64decode(msg.b64) : null)
      }
    }
    ws.onclose = (): void => {
      this.ws = null
      // do NOT null pending getBlobs on a TRANSIENT close — they are re-requested in onopen, and
      // each has its own 10s timeout backstop. Only a permanent close() drains them (review P1-b).
      if (!this.closed) {
        this.opts.onStatus?.('offline')
        // exponential backoff + jitter so N windows don't reconnect in lockstep and hammer the relay
        // (thundering herd) the instant Wi-Fi returns (audit B33)
        const backoff = Math.min(MAX_BACKOFF_MS, this.reconnectBaseMs * 2 ** this.retries)
        const delay = backoff + Math.floor(Math.random() * this.reconnectBaseMs)
        this.retries += 1
        this.reconnectTimer = setTimeout(() => this.connect(), delay)
      }
    }
    ws.onerror = (): void => {
      /* an onclose follows; reconnect handled there */
    }
  }

  private send(msg: Record<string, unknown>): boolean {
    if (this.ws && this.ws.readyState === OPEN) {
      this.ws.send(JSON.stringify(msg))
      return true
    }
    return false
  }

  private ensureRoom(docId: DocumentId): Room {
    let room = this.rooms.get(docId)
    if (!room) {
      room = { subs: new Set(), outbox: [] }
      this.rooms.set(docId, room)
    }
    return room
  }

  subscribe(docId: DocumentId, onFrame: (frame: Uint8Array) => void): () => void {
    const room = this.ensureRoom(docId)
    room.subs.add(onFrame)
    // always request a replay — a SECOND subscriber to the same room must also receive history, not
    // only the first (audit B32). The relay's replay is idempotent (Yjs dedups re-applied updates),
    // so a redundant sub for an already-joined room is harmless.
    this.send({ t: 'sub', doc: docId })
    return () => {
      room.subs.delete(onFrame)
    }
  }

  publish(docId: DocumentId, frame: Uint8Array, from: (f: Uint8Array) => void, opts?: { snapshot?: boolean }): void {
    const room = this.ensureRoom(docId)
    for (const s of room.subs) if (s !== from) s(frame) // same-process fan-out (echo guard)
    const wire = opts?.snapshot ? { t: 'snapshot', doc: docId, b64: b64encode(frame) } : { t: 'frame', doc: docId, b64: b64encode(frame) }
    if (!this.send(wire)) room.outbox.push(frame) // buffer if offline; re-sent as a plain frame on reconnect
  }

  onReconnect(cb: () => void): () => void {
    this.reconnectCbs.add(cb)
    return () => this.reconnectCbs.delete(cb)
  }

  private resolveBlob(blobId: string, value: Uint8Array | null): void {
    const waiters = this.blobReq.get(blobId)
    if (!waiters) return
    this.blobReq.delete(blobId)
    for (const w of waiters) {
      clearTimeout(w.timer)
      w.resolve(value)
    }
  }
  private drainBlobReq(): void {
    for (const id of [...this.blobReq.keys()]) this.resolveBlob(id, null)
  }

  async putBlob(blobId: string, ciphertext: Uint8Array): Promise<void> {
    const b64 = b64encode(ciphertext)
    if (!this.send({ t: 'putBlob', blobId, b64 })) this.blobOutbox.push({ blobId, b64 }) // buffer if offline
  }
  getBlob(blobId: string): Promise<Uint8Array | null> {
    return new Promise((resolve) => {
      const waiters = this.blobReq.get(blobId) ?? []
      const timer = setTimeout(() => {
        // time out ONLY this waiter — leave any concurrent / reconnect-re-requested waiters intact
        const arr = this.blobReq.get(blobId)
        if (arr) {
          const idx = arr.findIndex((w) => w.timer === timer)
          if (idx >= 0) arr.splice(idx, 1)
          if (arr.length === 0) this.blobReq.delete(blobId)
        }
        resolve(null)
      }, 10000)
      waiters.push({ resolve, timer })
      this.blobReq.set(blobId, waiters)
      // if offline, KEEP the waiter queued (onopen re-requests every pending getBlob; the 10s timer
      // is the backstop). Resolving null here would drop a waiter the reconnect means to serve (B18).
      this.send({ t: 'getBlob', blobId })
    })
  }
  async hasBlob(blobId: string): Promise<boolean> {
    return (await this.getBlob(blobId)) !== null
  }

  close(): void {
    this.closed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.drainBlobReq()
    this.ws?.close()
    this.ws = null
  }
}
