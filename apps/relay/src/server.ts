import { WebSocketServer, type WebSocket } from 'ws'
import { createServer } from 'node:http'
import { URL } from 'node:url'

/**
 * stickynote sync relay — DUMB and ZERO-KNOWLEDGE. It does exactly two things:
 *   - per-document room: append-only ciphertext frame log + broadcast to other subscribers
 *   - blob stash: put/get opaque ciphertext by id
 * It never holds a key and never sees plaintext (frames/blobs are AEAD ciphertext sealed
 * client-side under a per-doc key derived from the workspace Group Key). Any device with
 * the workspace key reads/writes; the relay only gates connections with a shared token.
 *
 * MVP note: rooms/blobs are IN-MEMORY. A relay restart loses accumulated history — every
 * device still holds its full local Yjs state, but a device that was OFFLINE across the
 * restart could miss updates. Durable log / snapshot-on-connect is the P1 hardening.
 */

interface Room {
  log: string[] // base64 ciphertext frames, in arrival order
  conns: Set<WebSocket>
}

interface ClientMsg {
  t?: string
  doc?: string
  b64?: string
  blobId?: string
}

export interface RelayOpts {
  port?: number
  host?: string
  /** shared connection token; if set, clients must pass ?token=… */
  token?: string
}

export interface RelayHandle {
  port: number
  close(): Promise<void>
}

export function startRelay(opts: RelayOpts = {}): Promise<RelayHandle> {
  const token = opts.token ?? process.env.RELAY_TOKEN
  const rooms = new Map<string, Room>()
  const blobs = new Map<string, string>() // blobId -> base64 ciphertext

  const room = (doc: string): Room => {
    let r = rooms.get(doc)
    if (!r) {
      r = { log: [], conns: new Set() }
      rooms.set(doc, r)
    }
    return r
  }

  const httpServer = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
      return
    }
    res.writeHead(404)
    res.end()
  })
  // an unhandled 'error' on the http.Server (e.g. a listen/socket fault) is also a process-killing
  // uncaughtException — same crash class as the WS one below (audit B5, review follow-up).
  httpServer.on('error', (err) => {
    console.error('[relay] http error:', err)
  })

  const wss = new WebSocketServer({ server: httpServer })
  // a socket-level 'error' with NO listener becomes an uncaughtException → the whole relay
  // process exits, taking every device's connection + all in-memory rooms with it. A single
  // malformed WebSocket frame (e.g. RSV bit set) from any client triggers it (audit B5). Both
  // the server and each connection must have an error listener so it's logged, not fatal.
  wss.on('error', (err) => {
    console.error('[relay] wss error:', err)
  })

  wss.on('connection', (ws, req) => {
    ws.on('error', (err) => {
      console.error('[relay] ws error:', err)
    })
    if (token) {
      const u = new URL(req.url ?? '/', 'http://localhost')
      if (u.searchParams.get('token') !== token) {
        ws.close(1008, 'unauthorized')
        return
      }
    }
    const subscribed = new Set<string>()

    ws.on('message', (data) => {
      let msg: ClientMsg
      try {
        msg = JSON.parse(data.toString()) as ClientMsg
      } catch {
        return
      }
      switch (msg.t) {
        case 'sub': {
          if (typeof msg.doc !== 'string') return
          const r = room(msg.doc)
          subscribed.add(msg.doc)
          r.conns.add(ws)
          for (const b64 of r.log) ws.send(JSON.stringify({ t: 'frame', doc: msg.doc, b64 })) // replay history
          break
        }
        case 'frame': {
          if (typeof msg.doc !== 'string' || typeof msg.b64 !== 'string') return
          const r = room(msg.doc)
          r.log.push(msg.b64)
          const out = JSON.stringify({ t: 'frame', doc: msg.doc, b64: msg.b64 })
          for (const c of r.conns) if (c !== ws && c.readyState === c.OPEN) c.send(out)
          break
        }
        case 'putBlob': {
          if (typeof msg.blobId === 'string' && typeof msg.b64 === 'string') blobs.set(msg.blobId, msg.b64)
          break
        }
        case 'getBlob': {
          if (typeof msg.blobId !== 'string') return
          ws.send(JSON.stringify({ t: 'blob', blobId: msg.blobId, b64: blobs.get(msg.blobId) ?? null }))
          break
        }
        default:
          break
      }
    })

    ws.on('close', () => {
      for (const d of subscribed) rooms.get(d)?.conns.delete(ws)
    })
  })

  return new Promise((resolve) => {
    httpServer.listen(opts.port ?? 0, opts.host ?? '0.0.0.0', () => {
      const addr = httpServer.address()
      const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 0)
      resolve({
        port,
        close: () =>
          new Promise<void>((res) => {
            wss.close(() => httpServer.close(() => res()))
          }),
      })
    })
  })
}
