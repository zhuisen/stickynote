import { WebSocketServer, type WebSocket } from 'ws'
import { createServer } from 'node:http'
import { URL } from 'node:url'
import { timingSafeEqual } from 'node:crypto'
import { promises as fsp, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * stickynote sync relay — DUMB and ZERO-KNOWLEDGE. It does exactly two things:
 *   - per-document room: a compacting ciphertext frame log + broadcast to other subscribers
 *   - blob stash: put/get opaque ciphertext by id
 * It never holds a key and never sees plaintext (frames/blobs are AEAD ciphertext sealed
 * client-side under a per-doc key derived from the workspace Group Key). Any device with
 * the workspace key reads/writes; the relay only gates connections with a shared token.
 *
 * Wire protocol (all payloads are opaque ciphertext):
 *   client → relay: {t:'auth',token} | {t:'sub',doc} | {t:'frame',doc,b64}
 *                   | {t:'snapshot',doc,b64} | {t:'putBlob',blobId,b64} | {t:'getBlob',blobId}
 *   relay → client: {t:'frame',doc,b64} | {t:'blob',blobId,b64|null}
 *
 * A 'snapshot' is a client-produced FULL-STATE frame that SUPERSEDES the whole prior log: the
 * relay drops the earlier frames and keeps just [snapshot], so the log stays bounded (no unbounded
 * growth, no O(all-history) replay). Clients also re-publish a snapshot on every reconnect, which
 * heals any frame that was lost to a half-dead socket (a send() that "succeeded" into a zombie
 * connection). rooms + blobs are persisted to disk when a dataDir is set, so a relay restart keeps
 * history instead of silently starting empty. (audit B4/B6/B21/B22)
 */

interface LogEntry {
  b64: string
  snap?: boolean
}
interface Room {
  log: LogEntry[]
  conns: Set<WebSocket>
}

interface ClientMsg {
  t?: string
  doc?: string
  b64?: string
  blobId?: string
  token?: string
}

export interface RelayOpts {
  port?: number
  host?: string
  /** shared connection token; if set, clients auth via ?token= (back-compat) or a first {t:'auth'} msg */
  token?: string
  /** persist rooms + blobs here so a restart keeps history; omit for in-memory (tests). */
  dataDir?: string
  /** drop WS messages larger than this many bytes (cheap memory-DoS guard). default 8 MiB. */
  maxPayload?: number
}

export interface RelayHandle {
  port: number
  close(): Promise<void>
}

// a client that never snapshots (buggy/old) must not grow a room without bound: past this many
// frames we drop the oldest half. A late joiner then briefly misses old history until any live
// editor's next snapshot heals it — bounded memory wins over unbounded retention. (audit B6 backstop)
const LOG_HARD_CAP = 10000

export async function startRelay(opts: RelayOpts = {}): Promise<RelayHandle> {
  const token = opts.token ?? process.env.RELAY_TOKEN
  const maxPayload = opts.maxPayload ?? 8 * 1024 * 1024
  const dataDir = opts.dataDir
  const roomsFile = dataDir ? join(dataDir, 'rooms.json') : null
  const blobsDir = dataDir ? join(dataDir, 'blobs') : null

  const rooms = new Map<string, Room>()
  const memBlobs = new Map<string, string>() // used only when no dataDir (tests): blobId -> base64
  let blobTmpSeq = 0 // unique temp suffix so concurrent writes of the same blob never share a temp file

  // ---- durable state (only when dataDir is configured) ----
  if (dataDir) {
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(blobsDir as string, { recursive: true })
    if (roomsFile && existsSync(roomsFile)) {
      try {
        const parsed = JSON.parse(await fsp.readFile(roomsFile, 'utf8')) as Record<string, LogEntry[]>
        for (const [doc, log] of Object.entries(parsed)) rooms.set(doc, { log, conns: new Set() })
      } catch (e) {
        console.error('[relay] failed to load rooms.json:', e)
      }
    }
  }

  const dumpRooms = (): string => {
    const out: Record<string, LogEntry[]> = {}
    for (const [doc, r] of rooms) out[doc] = r.log
    return JSON.stringify(out)
  }
  const flushRooms = async (): Promise<void> => {
    if (!roomsFile) return
    const tmp = `${roomsFile}.tmp`
    await fsp.writeFile(tmp, dumpRooms())
    await fsp.rename(tmp, roomsFile)
  }
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  const persistRooms = (): void => {
    if (!roomsFile || saveTimer) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      flushRooms().catch((e) => console.error('[relay] rooms persist failed:', e))
    }, 400)
  }

  // blob ids are BLAKE2b-256 hex (safe as a filename); reject anything else so a hostile id can't
  // escape blobsDir or collide with rooms.json.
  const safeBlobId = (id: string): boolean => id.length >= 1 && id.length <= 128 && /^[a-f0-9]+$/i.test(id)
  const putBlobStore = async (id: string, b64: string): Promise<void> => {
    if (!safeBlobId(id)) return
    if (blobsDir) {
      const p = join(blobsDir, id)
      const tmp = `${p}.tmp${blobTmpSeq++}`
      await fsp.writeFile(tmp, b64)
      await fsp.rename(tmp, p)
    } else {
      memBlobs.set(id, b64)
    }
  }
  const getBlobStore = async (id: string): Promise<string | null> => {
    if (!safeBlobId(id)) return null
    if (blobsDir) {
      try {
        return await fsp.readFile(join(blobsDir, id), 'utf8')
      } catch {
        return null
      }
    }
    return memBlobs.get(id) ?? null
  }

  const room = (doc: string): Room => {
    let r = rooms.get(doc)
    if (!r) {
      r = { log: [], conns: new Set() }
      rooms.set(doc, r)
    }
    return r
  }

  const tokensMatch = (got: string): boolean => {
    if (!token) return true
    const a = Buffer.from(got)
    const b = Buffer.from(token)
    return a.length === b.length && timingSafeEqual(a, b)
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

  const wss = new WebSocketServer({ server: httpServer, maxPayload }) // maxPayload: memory-DoS guard (B23)
  // a socket-level 'error' with NO listener becomes an uncaughtException → the whole relay process
  // exits, taking every device's connection + all rooms with it. A single malformed WebSocket frame
  // from any client triggers it (audit B5). Both the server and each connection need a listener.
  wss.on('error', (err) => {
    console.error('[relay] wss error:', err)
  })

  wss.on('connection', (ws, req) => {
    ws.on('error', (err) => {
      console.error('[relay] ws error:', err)
    })
    // Auth: a valid ?token= in the URL pre-authorizes (back-compat with older clients); otherwise
    // the FIRST message must be {t:'auth',token}. Keeping the token out of the URL avoids leaking it
    // into reverse-proxy access logs (audit B24). Comparison is length-checked + constant-time.
    let authed = !token
    if (token && !authed) {
      try {
        const q = new URL(req.url ?? '/', 'http://localhost').searchParams.get('token')
        if (q && tokensMatch(q)) authed = true
      } catch {
        /* no usable query token — fall through to first-message auth */
      }
    }
    const subscribed = new Set<string>()
    const send = (o: unknown): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(o))
    }
    // force-close a connection that never authenticates, so an unauthed peer can't hold a socket
    // open indefinitely as a cheap pre-auth resource sink (review P2).
    let authTimer: ReturnType<typeof setTimeout> | null = authed
      ? null
      : setTimeout(() => {
          if (!authed && ws.readyState === ws.OPEN) ws.close(1008, 'auth timeout')
        }, 10000)
    const clearAuthTimer = (): void => {
      if (authTimer) {
        clearTimeout(authTimer)
        authTimer = null
      }
    }

    ws.on('message', (data) => {
      let msg: ClientMsg
      try {
        msg = JSON.parse(data.toString()) as ClientMsg
      } catch {
        return
      }
      if (!authed) {
        if (msg.t === 'auth' && typeof msg.token === 'string' && tokensMatch(msg.token)) {
          authed = true
          clearAuthTimer()
          return
        }
        ws.close(1008, 'unauthorized')
        return
      }
      switch (msg.t) {
        case 'auth':
          return // already authorized
        case 'sub': {
          if (typeof msg.doc !== 'string') return
          const r = room(msg.doc)
          subscribed.add(msg.doc)
          r.conns.add(ws)
          for (const e of r.log) send({ t: 'frame', doc: msg.doc, b64: e.b64 }) // replay (bounded) history
          break
        }
        case 'frame': {
          if (typeof msg.doc !== 'string' || typeof msg.b64 !== 'string') return
          const r = room(msg.doc)
          r.log.push({ b64: msg.b64 })
          if (r.log.length > LOG_HARD_CAP) {
            // never drop the base snapshot — frames before it depend on state a late joiner could
            // not reconstruct. Keep from the last snapshot onward; if there is none, drop oldest half.
            let lastSnap = -1
            for (let i = r.log.length - 1; i >= 0; i--)
              if (r.log[i]!.snap) {
                lastSnap = i
                break
              }
            const dropTo = lastSnap > 0 ? lastSnap : r.log.length - Math.floor(LOG_HARD_CAP / 2)
            if (dropTo > 0) r.log.splice(0, dropTo)
            console.warn(`[relay] room ${msg.doc} exceeded ${LOG_HARD_CAP} frames — compacted to ${r.log.length}`)
          }
          const out = JSON.stringify({ t: 'frame', doc: msg.doc, b64: msg.b64 })
          for (const c of r.conns) if (c !== ws && c.readyState === c.OPEN) c.send(out)
          persistRooms()
          break
        }
        case 'snapshot': {
          if (typeof msg.doc !== 'string' || typeof msg.b64 !== 'string') return
          const r = room(msg.doc)
          r.log = [{ b64: msg.b64, snap: true }] // a full-state snapshot supersedes the whole log (compaction)
          const out = JSON.stringify({ t: 'frame', doc: msg.doc, b64: msg.b64 })
          for (const c of r.conns) if (c !== ws && c.readyState === c.OPEN) c.send(out)
          persistRooms()
          break
        }
        case 'putBlob': {
          if (typeof msg.blobId === 'string' && typeof msg.b64 === 'string') void putBlobStore(msg.blobId, msg.b64)
          break
        }
        case 'getBlob': {
          if (typeof msg.blobId !== 'string') return
          const id = msg.blobId
          void getBlobStore(id).then((b64) => send({ t: 'blob', blobId: id, b64: b64 ?? null }))
          break
        }
        default:
          break
      }
    })

    ws.on('close', () => {
      clearAuthTimer()
      for (const d of subscribed) rooms.get(d)?.conns.delete(ws)
    })
  })

  return new Promise((resolve) => {
    httpServer.listen(opts.port ?? 0, opts.host ?? '0.0.0.0', () => {
      const addr = httpServer.address()
      const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 0)
      resolve({
        port,
        close: async () => {
          if (saveTimer) {
            clearTimeout(saveTimer)
            saveTimer = null
          }
          await flushRooms() // final durable write so a graceful stop never loses recent frames
          // force-close live sockets so httpServer.close() can't hang waiting on an upgraded
          // WebSocket connection whose client hasn't noticed the shutdown yet (also lets a client
          // detect the drop immediately and reconnect fast rather than idling on a zombie socket).
          for (const client of wss.clients) client.terminate()
          await new Promise<void>((res) => wss.close(() => httpServer.close(() => res())))
        },
      })
    })
  })
}
