import { describe, it, expect } from 'vitest'
import net from 'node:net'
import http from 'node:http'
import { startRelay } from '../src/server.js'
import { EncryptedSyncProvider, WebSocketTransport, deriveWorkspaceKey } from '@stickynote/core'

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
    await a.putBlob('blob-abc', ct)
    await delay(80)
    const got = await b.getBlob('blob-abc')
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
})
