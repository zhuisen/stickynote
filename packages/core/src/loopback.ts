import * as Y from 'yjs'

/**
 * LoopbackHub — an in-memory multi-client sync simulator for tests/dev.
 *
 * It connects several Y.Docs that represent the SAME logical document on
 * different "devices" and fans every local update out to the peers (relay-like
 * broadcast, sender excluded). There is NO encryption here — that is secsync's
 * job behind SyncProvider. The hub exists purely to validate CRDT convergence
 * end-to-end and to exercise the cross-window/peer emit-loop guard.
 *
 * Loop guard (review MED-8): updates applied from the hub use origin `HUB_ORIGIN`;
 * the per-doc handler ignores updates with that origin, so a relayed update is
 * never re-broadcast — no amplification loop, no duplicate persistence.
 */

export const HUB_ORIGIN = Symbol('stickynote.loopback.hub')

export class LoopbackHub {
  private readonly peers = new Set<Y.Doc>()
  private readonly handlers = new Map<Y.Doc, (update: Uint8Array, origin: unknown) => void>()
  /** Counts genuine local-origin broadcasts (not relayed echoes) — used to assert no loop. */
  broadcastCount = 0

  connect(doc: Y.Doc): void {
    if (this.peers.has(doc)) return
    // Bring the newcomer and the existing peers into sync first.
    for (const peer of this.peers) {
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), HUB_ORIGIN)
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc), HUB_ORIGIN)
    }
    const handler = (update: Uint8Array, origin: unknown): void => {
      if (origin === HUB_ORIGIN) return // relayed echo — do not re-broadcast
      this.broadcastCount++
      for (const peer of this.peers) {
        if (peer !== doc) Y.applyUpdate(peer, update, HUB_ORIGIN)
      }
    }
    doc.on('update', handler)
    this.handlers.set(doc, handler)
    this.peers.add(doc)
  }

  disconnect(doc: Y.Doc): void {
    const handler = this.handlers.get(doc)
    if (handler) doc.off('update', handler)
    this.handlers.delete(doc)
    this.peers.delete(doc)
  }

  size(): number {
    return this.peers.size
  }
}
