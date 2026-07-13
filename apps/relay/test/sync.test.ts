import { describe, it, expect } from 'vitest'
import net from 'node:net'
import http from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startRelay } from '../src/server.js'
import { WebSocket as NodeWebSocket } from 'ws'
import { EncryptedSyncProvider, WebSocketTransport, deriveWorkspaceKey } from '@stickynote/core'

// WebSocketTransport defaults to the GLOBAL WebSocket (present in the webview + Node ≥ 22). CI runs
// on Node 20, which has no global WebSocket → `this.WS is not a constructor`. Provide the `ws` client
// the relay already depends on; set it unconditionally so the suite exercises the same client on
// every Node version instead of silently depending on the runner's Node.
;(globalThis as { WebSocket?: unknown }).WebSocket = NodeWebSocket

const GK = deriveWorkspaceKey('integration-test-key')

// the RFC 6455 §1.3 example handshake nonce ("the sample nonce" b64-encoded) — NOT a credential
const WS_HANDSHAKE_KEY = Buffer.from('the sample nonce').toString('base64')

function httpGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
      let body = ''
      res.on('data', (c) => (body += c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
    })
    req.on('error', reject)
  })
}

/** Do the WS handshake by hand, then send an UNMASKED client frame — a protocol violation
 * (RFC 6455 §5.1) that makes `ws` emit a socket-level 'error'. Without a listener that becomes an
 * uncaughtException and kills the relay process (audit B5). */
function sendMalformedFrame(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        'GET / HTTP/1.1\r\n' +
          `Host: 127.0.0.1:${port}\r\n` +
          'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Key: ${WS_HANDSHAKE_KEY}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      )
    })
    let hs = ''
    let upgraded = false
    sock.on('data', (buf) => {
      if (upgraded) return
      hs += buf.toString('latin1')
      if (hs.includes('\r\n\r\n')) {
        upgraded = true
        sock.write(Buffer.from([0x81, 0x01, 0x41])) // FIN+text, len 1, mask bit unset → illegal
        setTimeout(() => {
          sock.destroy()
          resolve()
        }, 100)
      }
    })
    sock.on('error', () => resolve()) // relay may reset us after the violation — expected
    setTimeout(() => reject(new Error('handshake timed out')), 2000)
  })
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}
function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const tick = (): void => {
      if (cond()) return resolve()
      if (Date.now() - t0 > timeoutMs) return reject(new Error('waitFor timed out'))
      setTimeout(tick, 10)
    }
    tick()
  })
}

describe('end-to-end sync over a real WebSocket relay', () => {
  it('two devices converge through the relay; concurrent edits both survive', async () => {
    const relay = await startRelay({ port: 0 })
    const url = `ws://127.0.0.1:${relay.port}`
    const tA = new WebSocketTransport({ url })
    const tB = new WebSocketTransport({ url })
    const a = new EncryptedSyncProvider({ transport: tA, workspaceKey: GK })
    const b = new EncryptedSyncProvider({ transport: tB, workspaceKey: GK })
    const ha = await a.openDoc('note-1')
    const hb = await b.openDoc('note-1')
    await delay(120) // let both sockets open + subscribe

    ha.ydoc.getText('body').insert(0, 'hello over the wire')
    await waitFor(() => hb.ydoc.getText('body').toString() === 'hello over the wire')

    hb.ydoc.getText('body').insert(0, 'B-says ')
    await waitFor(() => ha.ydoc.getText('body').toString().includes('B-says'))
    expect(ha.ydoc.getText('body').toString()).toBe(hb.ydoc.getText('body').toString())

    tA.close()
    tB.close()
    await relay.close()
  })

  it('a device that joins LATER catches up from the relay log', async () => {
    const relay = await startRelay({ port: 0 })
    const url = `ws://127.0.0.1:${relay.port}`
    const tA = new WebSocketTransport({ url })
    const a = new EncryptedSyncProvider({ transport: tA, workspaceKey: GK })
    const ha = await a.openDoc('note-2')
    await delay(120)
    ha.ydoc.getText('body').insert(0, 'written before B joined')
    await delay(120)

    const tB = new WebSocketTransport({ url })
    const b = new EncryptedSyncProvider({ transport: tB, workspaceKey: GK })
    const hb = await b.openDoc('note-2')
    await waitFor(() => hb.ydoc.getText('body').toString() === 'written before B joined')

    tA.close()
    tB.close()
    await relay.close()
  })

  it('a wrong-key device on the same relay cannot read the content (E2EE on the wire)', async () => {
    const relay = await startRelay({ port: 0 })
    const url = `ws://127.0.0.1:${relay.port}`
    const tA = new WebSocketTransport({ url })
    const tM = new WebSocketTransport({ url })
    const a = new EncryptedSyncProvider({ transport: tA, workspaceKey: deriveWorkspaceKey('right-key') })
    const m = new EncryptedSyncProvider({ transport: tM, workspaceKey: deriveWorkspaceKey('wrong-key') })
    const ha = await a.openDoc('note-3')
    const hm = await m.openDoc('note-3')
    await delay(120)

    ha.ydoc.getText('body').insert(0, 'classified')
    await delay(250) // give the frame time to arrive at M (it just can't decrypt it)
    expect(hm.ydoc.getText('body').toString()).toBe('')

    tA.close()
    tM.close()
    await relay.close()
  })

  it('encrypted blob put on one device is fetchable on another', async () => {
    const relay = await startRelay({ port: 0 })
    const url = `ws://127.0.0.1:${relay.port}`
    const tA = new WebSocketTransport({ url })
    const tB = new WebSocketTransport({ url })
    const a = new EncryptedSyncProvider({ transport: tA, workspaceKey: GK })
    const b = new EncryptedSyncProvider({ transport: tB, workspaceKey: GK })
    await delay(120)

    const ct = new TextEncoder().encode('already-encrypted-image-bytes')
    // real blob ids are BLAKE2b-256 hex; the relay path-validates them (rejects non-hex → no traversal)
    const blobId = 'deadbeefcafe0123456789abcdef0123456789abcdef0123456789abcdef0123'
    await a.putBlob(blobId, ct)
    await delay(80)
    const got = await b.getBlob(blobId)
    expect(got).not.toBeNull()
    expect(new TextDecoder().decode(got!)).toBe('already-encrypted-image-bytes')

    tA.close()
    tB.close()
    await relay.close()
  })

  it('a malformed WebSocket frame does not crash the relay (audit B5)', async () => {
    const relay = await startRelay({ port: 0 })
    await sendMalformedFrame(relay.port)
    await delay(100)

    // the process is still up: /health answers AND a fresh pair can still sync end-to-end
    const health = await httpGet(relay.port, '/health')
    expect(health.status).toBe(200)
    expect(health.body).toBe('ok')

    const url = `ws://127.0.0.1:${relay.port}`
    const tA = new WebSocketTransport({ url })
    const tB = new WebSocketTransport({ url })
    const a = new EncryptedSyncProvider({ transport: tA, workspaceKey: GK })
    const b = new EncryptedSyncProvider({ transport: tB, workspaceKey: GK })
    const ha = await a.openDoc('note-after-malformed')
    const hb = await b.openDoc('note-after-malformed')
    await delay(120)
    ha.ydoc.getText('body').insert(0, 'still alive')
    await waitFor(() => hb.ydoc.getText('body').toString() === 'still alive')
    expect(hb.ydoc.getText('body').toString()).toBe('still alive')

    tA.close()
    tB.close()
    await relay.close()
  })

  it('rooms + blobs survive a relay restart when a dataDir is set (audit B22)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-durable-'))
    try {
      let relay = await startRelay({ port: 0, dataDir: dir })
      let url = `ws://127.0.0.1:${relay.port}`
      const tA = new WebSocketTransport({ url })
      const a = new EncryptedSyncProvider({ transport: tA, workspaceKey: GK })
      const ha = await a.openDoc('durable-doc')
      await delay(120)
      ha.ydoc.getText('body').insert(0, 'persisted across restart')
      const ct = new TextEncoder().encode('ciphertext-image')
      const blobId = 'aa11bb22cc33dd44ee55ff66aa77bb88cc99dd00ee11ff22aa33bb44cc55dd66'
      await a.putBlob(blobId, ct)
      await delay(500) // let the debounced rooms.json + the blob file land on disk

      tA.close()
      await relay.close() // graceful stop flushes a final rooms.json

      // restart from the SAME dataDir — a brand-new device must see the persisted content + blob
      relay = await startRelay({ port: 0, dataDir: dir })
      url = `ws://127.0.0.1:${relay.port}`
      const tC = new WebSocketTransport({ url })
      const c = new EncryptedSyncProvider({ transport: tC, workspaceKey: GK })
      const hc = await c.openDoc('durable-doc')
      await waitFor(() => hc.ydoc.getText('body').toString() === 'persisted across restart', 3000)
      expect(hc.ydoc.getText('body').toString()).toBe('persisted across restart')
      const gotBlob = await c.getBlob(blobId)
      expect(gotBlob).not.toBeNull()
      expect(new TextDecoder().decode(gotBlob!)).toBe('ciphertext-image')

      tC.close()
      await relay.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('snapshot compaction keeps the persisted log bounded under many edits (audit B6/B21)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-compact-'))
    try {
      const relay = await startRelay({ port: 0, dataDir: dir })
      const url = `ws://127.0.0.1:${relay.port}`
      const tA = new WebSocketTransport({ url })
      // snapshot every 10 local ops so a burst of edits compacts the room log
      const a = new EncryptedSyncProvider({ transport: tA, workspaceKey: GK, snapshotEveryOps: 10 })
      const ha = await a.openDoc('compact-doc')
      await delay(120)
      for (let i = 0; i < 120; i++) ha.ydoc.getText('body').insert(0, 'x')
      await delay(600) // let the last snapshot + debounced persist land

      const rooms = JSON.parse(readFileSync(join(dir, 'rooms.json'), 'utf8')) as Record<string, Array<{ snap?: boolean }>>
      const log = rooms['compact-doc'] ?? []
      // 120 edits WITHOUT compaction would be 120+ frames; a snapshot supersedes the log, so the
      // retained log is short and its first entry is a snapshot.
      expect(log.length).toBeLessThan(20)
      expect(log[0]?.snap).toBe(true)

      tA.close()
      await relay.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('after a relay restart, a reconnecting device re-seeds its state for a new joiner (audit B4)', async () => {
    // grab a free port so we can restart the relay on the SAME address the client keeps reconnecting to
    const probe = await startRelay({ port: 0 })
    const port = probe.port
    await probe.close()
    const url = `ws://127.0.0.1:${port}`

    let relay = await startRelay({ port }) // IN-MEMORY: a restart wipes the log — only a client re-seed heals it
    const tA = new WebSocketTransport({ url, reconnectMs: 100 })
    const a = new EncryptedSyncProvider({ transport: tA, workspaceKey: GK, snapshotEveryOps: 5 })
    const ha = await a.openDoc('reseed-doc')
    await delay(150)
    ha.ydoc.getText('body').insert(0, 'seeded before the outage')
    await delay(150)

    await relay.close() // relay dies; A's socket drops and it starts reconnecting
    await delay(80)
    relay = await startRelay({ port }) // comes back EMPTY — A's onReconnect must re-publish a snapshot
    await delay(500)

    // a NEW device can only obtain the content if A re-seeded it after the restart
    const tC = new WebSocketTransport({ url, reconnectMs: 100 })
    const c = new EncryptedSyncProvider({ transport: tC, workspaceKey: GK })
    const hc = await c.openDoc('reseed-doc')
    await waitFor(() => hc.ydoc.getText('body').toString() === 'seeded before the outage', 4000)
    expect(hc.ydoc.getText('body').toString()).toBe('seeded before the outage')

    tA.close()
    tC.close()
    await relay.close()
  }, 20000)

  it('token: first-message auth accepted, wrong token rejected, URL token still works (audit B24)', async () => {
    const relay = await startRelay({ port: 0, token: 'sekret-token' })
    const url = `ws://127.0.0.1:${relay.port}`

    // wrong token → the relay closes the socket (unauthorized)
    const tBad = new WebSocketTransport({ url, token: 'nope', reconnectMs: 60000 })
    const bad = new EncryptedSyncProvider({ transport: tBad, workspaceKey: GK })
    const hbad = await bad.openDoc('gated-doc')
    await delay(200)

    // correct token via the first-message auth path
    const tA = new WebSocketTransport({ url, token: 'sekret-token' })
    const a = new EncryptedSyncProvider({ transport: tA, workspaceKey: GK })
    const ha = await a.openDoc('gated-doc')
    await delay(150)
    ha.ydoc.getText('body').insert(0, 'authorized content')

    // correct token via the back-compat URL query
    const tB = new WebSocketTransport({ url: `${url}?token=sekret-token` })
    const b = new EncryptedSyncProvider({ transport: tB, workspaceKey: GK })
    const hb = await b.openDoc('gated-doc')
    await waitFor(() => hb.ydoc.getText('body').toString() === 'authorized content', 3000)
    expect(hb.ydoc.getText('body').toString()).toBe('authorized content')
    // the wrong-token device never received the content (it was disconnected)
    expect(hbad.ydoc.getText('body').toString()).toBe('')

    tBad.close()
    tA.close()
    tB.close()
    await relay.close()
  })
})
