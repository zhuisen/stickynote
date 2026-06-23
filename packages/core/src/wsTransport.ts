import type { SyncTransport } from './encryptedProvider.js'
import type { DocumentId } from './syncProvider.js'

/**
 * WebSocketTransport — the real, deployable `SyncTransport` for EncryptedSyncProvider.
 * Multiplexes any number of per-doc rooms over a single WebSocket to the relay. Uses the
 * GLOBAL `WebSocket` (present in the webview and in Node ≥ 22), so core stays free of a
 * `ws` client dependency. Frames and blobs on the wire are opaque ciphertext.
 *
 * Offline-tolerant: frames published while disconnected are buffered per room and flushed
 * on reconnect; on (re)subscribe the relay replays the room's frame log, so a device that
 * was offline catches up. The relay is a dumb cache+broadcast — never a key holder.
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
  outbox: Uint8Array[] // frames published while offline, flushed on (re)connect
}

export type WsStatus = 'connecting' | 'online' | 'offline'

export interface WsTransportOpts {
  /** relay base URL, e.g. wss://relay.example or ws://127.0.0.1:8787 */
  url: string
  /** shared relay/workspace token (gate; the relay still only ever sees ciphertext) */
  token?: string
  /** override the WebSocket constructor (tests/Node); defaults to the global WebSocket */
  WebSocketImpl?: WebSocketCtor
  /** reconnect backoff in ms (default 1000) */
  reconnectMs?: number
  /** connection status callback (for a UI indicator) */
  onStatus?: (s: WsStatus) => void
}

export class WebSocketTransport implements SyncTransport {
  private ws: WebSocketLike | null = null
  private readonly rooms = new Map<DocumentId, Room>()
  private closed = false
  private readonly WS: WebSocketCtor
  private readonly reconnectMs: number
  // multiple getBlob(sameId) in flight all get resolved together; never overwrite/lose a waiter
  private readonly blobReq = new Map<string, Array<(v: Uint8Array | null) => void>>()
  private readonly blobOutbox: Array<{ blobId: string; b64: string }> = [] // putBlob buffered while offline

  constructor(private readonly opts: WsTransportOpts) {
    this.WS = opts.WebSocketImpl ?? (globalThis as unknown as { WebSocket: WebSocketCtor }).WebSocket
    this.reconnectMs = opts.reconnectMs ?? 1000
    this.connect()
  }

  private endpoint(): string {
    return this.opts.token ? `${this.opts.url}?token=${encodeURIComponent(this.opts.token)}` : this.opts.url
  }

  private connect(): void {
    if (this.closed) return
    this.opts.onStatus?.('connecting')
    const ws = new this.WS(this.endpoint())
    this.ws = ws
    ws.onopen = (): void => {
      this.opts.onStatus?.('online')
      for (const [doc, room] of this.rooms) {
        this.send({ t: 'sub', doc })
        for (const f of room.outbox) this.send({ t: 'frame', doc, b64: b64encode(f) })
        room.outbox.length = 0
      }
      for (const b of this.blobOutbox) this.send({ t: 'putBlob', blobId: b.blobId, b64: b.b64 }) // flush offline blobs
      this.blobOutbox.length = 0
      for (const id of this.blobReq.keys()) this.send({ t: 'getBlob', blobId: id }) // re-request after a reconnect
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
        setTimeout(() => this.connect(), this.reconnectMs)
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
    const fresh = room.subs.size === 0
    room.subs.add(onFrame)
    if (fresh) this.send({ t: 'sub', doc: docId }) // relay replays the room log on sub
    return () => {
      room.subs.delete(onFrame)
    }
  }

  publish(docId: DocumentId, frame: Uint8Array, from: (f: Uint8Array) => void): void {
    const room = this.ensureRoom(docId)
    for (const s of room.subs) if (s !== from) s(frame) // same-process fan-out (echo guard)
    if (!this.send({ t: 'frame', doc: docId, b64: b64encode(frame) })) room.outbox.push(frame) // buffer if offline
  }

  private resolveBlob(blobId: string, value: Uint8Array | null): void {
    const waiters = this.blobReq.get(blobId)
    if (!waiters) return
    this.blobReq.delete(blobId)
    for (const w of waiters) w(value)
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
      waiters.push(resolve)
      this.blobReq.set(blobId, waiters)
      setTimeout(() => this.resolveBlob(blobId, null), 10000) // never hang (no-op if already resolved)
      if (!this.send({ t: 'getBlob', blobId })) this.resolveBlob(blobId, null)
    })
  }
  async hasBlob(blobId: string): Promise<boolean> {
    return (await this.getBlob(blobId)) !== null
  }

  close(): void {
    this.closed = true
    this.drainBlobReq()
    this.ws?.close()
    this.ws = null
  }
}
