import * as Y from 'yjs'

/**
 * DemoNet — a latency-aware, multi-document, multi-device sync simulator.
 *
 * Each (channelId) models one synced document (the index doc, or one note doc).
 * Each channel keeps a "relay" Y.Doc (the server's merged truth) + a set of device
 * subscriptions. This mirrors the real architecture (per-document relay rooms,
 * relay sees only opaque updates) minus the E2EE. Offline/online and network
 * latency are modelled so the UI can show CRDT offline-merge and live convergence.
 */

const REMOTE = Symbol('demo.net.remote')

interface Sub {
  ydoc: Y.Doc
}
interface Channel {
  relay: Y.Doc
  subs: Map<string, Sub> // deviceId -> sub
}

export class DemoNet {
  private readonly channels = new Map<string, Channel>()
  /** relay blob store — holds CIPHERTEXT only, keyed by blobId (content-addressed). */
  readonly blobStore = new Map<string, Uint8Array>()
  latency = 120
  onChange: (() => void) | null = null
  private readonly onlineState = new Map<string, boolean>()

  isOnline(device: string): boolean {
    return this.onlineState.get(device) ?? true
  }

  setOnline(device: string, on: boolean): void {
    this.onlineState.set(device, on)
    if (on) {
      // reconnect: two-way resync every channel this device subscribes to
      for (const ch of this.channels.values()) {
        const sub = ch.subs.get(device)
        if (sub) this.resync(ch, device, sub.ydoc)
      }
    }
    this.onChange?.()
  }

  private channel(id: string): Channel {
    let ch = this.channels.get(id)
    if (!ch) {
      ch = { relay: new Y.Doc(), subs: new Map() }
      this.channels.set(id, ch)
    }
    return ch
  }

  /** Subscribe a device's Y.Doc to a channel. */
  join(channelId: string, device: string, ydoc: Y.Doc): void {
    const ch = this.channel(channelId)
    ch.subs.set(device, { ydoc })
    if (this.isOnline(device)) this.resync(ch, device, ydoc)

    ydoc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE) return // applied from the network — never re-publish (loop guard)
      if (!this.isOnline(device)) return // offline: stays local, flushed on reconnect
      Y.applyUpdate(ch.relay, update)
      this.fanout(ch, device, update)
    })
  }

  /** Bidirectional state-vector sync between a device doc and the relay, then fan out the delta. */
  private resync(ch: Channel, device: string, ydoc: Y.Doc): void {
    const toDevice = Y.encodeStateAsUpdate(ch.relay, Y.encodeStateVector(ydoc))
    Y.applyUpdate(ydoc, toDevice, REMOTE)
    const toRelay = Y.encodeStateAsUpdate(ydoc, Y.encodeStateVector(ch.relay))
    Y.applyUpdate(ch.relay, toRelay)
    this.fanout(ch, device, toRelay)
  }

  private fanout(ch: Channel, from: string, update: Uint8Array): void {
    for (const [dev, sub] of ch.subs) {
      if (dev === from || !this.isOnline(dev)) continue
      const target = sub.ydoc
      window.setTimeout(() => Y.applyUpdate(target, update, REMOTE), this.latency)
    }
  }
}
