import { describe, it, expect } from 'vitest'
import * as Y from 'yjs'
import {
  createIndexDoc,
  upsertNoteMeta,
  tombstoneNote,
  listLiveNotes,
  readNoteMeta,
  purgeOldTombstones,
  newNoteId,
  LoopbackHub,
} from '../src/index.js'

function clone(doc: Y.Doc): Y.Doc {
  const d = new Y.Doc()
  Y.applyUpdateV2(d, Y.encodeStateAsUpdateV2(doc))
  return d
}

describe('index doc (D2) — concurrent convergence + lazy-load metadata', () => {
  it('concurrent add X / add Y / tombstone Z converges with no lost entries', () => {
    const base = createIndexDoc()
    const z = newNoteId()
    upsertNoteMeta(base, z, { title: 'Z', createdAt: 1, updatedAt: 1, pinned: false, tags: [], deleted: false })

    const a = clone(base)
    const b = clone(base)
    const x = newNoteId()
    const y = newNoteId()
    upsertNoteMeta(a, x, { title: 'X', createdAt: 2, updatedAt: 2, pinned: false, tags: [], deleted: false })
    tombstoneNote(a, z, 3)
    upsertNoteMeta(b, y, { title: 'Y', createdAt: 4, updatedAt: 4, pinned: false, tags: [], deleted: false })

    const ua = Y.encodeStateAsUpdateV2(a)
    const ub = Y.encodeStateAsUpdateV2(b)
    Y.applyUpdateV2(a, ub)
    Y.applyUpdateV2(b, ua)

    expect(Y.encodeStateAsUpdateV2(a)).toEqual(Y.encodeStateAsUpdateV2(b))
    expect(listLiveNotes(a).map((n) => n.id).sort()).toEqual([x, y].sort())
    expect(readNoteMeta(a, z)?.deleted).toBe(true)
  })

  it('concurrent edit-vs-tombstone on the SAME note merges field-by-field (title edit + tombstone both survive)', () => {
    const base = createIndexDoc()
    const n = newNoteId()
    upsertNoteMeta(base, n, { title: 'orig', createdAt: 1, updatedAt: 1, pinned: false, tags: [], deleted: false })

    const a = clone(base)
    const b = clone(base)
    upsertNoteMeta(a, n, { title: 'edited', updatedAt: 5 }) // device A edits title
    tombstoneNote(b, n, 6) // device B deletes

    const ua = Y.encodeStateAsUpdateV2(a)
    const ub = Y.encodeStateAsUpdateV2(b)
    Y.applyUpdateV2(a, ub)
    Y.applyUpdateV2(b, ua)

    expect(Y.encodeStateAsUpdateV2(a)).toEqual(Y.encodeStateAsUpdateV2(b))
    expect(readNoteMeta(a, n)).toEqual(readNoteMeta(b, n))
    expect(readNoteMeta(a, n)?.deleted).toBe(true)
    expect(readNoteMeta(a, n)?.title).toBe('edited')
  })

  it('multi-client (3 devices via LoopbackHub) converge to the same live set with no rebroadcast loop', () => {
    const hub = new LoopbackHub()
    const docs = [createIndexDoc(), createIndexDoc(), createIndexDoc()]
    docs.forEach((d) => hub.connect(d))

    const ids = docs.map((d, i) => {
      const id = newNoteId()
      upsertNoteMeta(d, id, {
        title: `note-${i}`,
        createdAt: i,
        updatedAt: i,
        pinned: false,
        tags: [],
        deleted: false,
      })
      return id
    })

    const want = [...ids].sort()
    for (const d of docs) {
      expect(listLiveNotes(d).map((n) => n.id).sort()).toEqual(want)
      expect(Y.encodeStateAsUpdateV2(d)).toEqual(Y.encodeStateAsUpdateV2(docs[0]!))
    }
    // exactly 3 genuine local broadcasts (one per device's add) — relayed echoes did not re-broadcast
    expect(hub.broadcastCount).toBe(3)
  })

  it('purgeOldTombstones removes only tombstones older than the retention window', () => {
    const doc = createIndexDoc()
    const old = newNoteId()
    const recent = newNoteId()
    upsertNoteMeta(doc, old, { title: 'o', createdAt: 1, updatedAt: 1, pinned: false, tags: [], deleted: false })
    upsertNoteMeta(doc, recent, { title: 'r', createdAt: 1, updatedAt: 1, pinned: false, tags: [], deleted: false })
    tombstoneNote(doc, old, 1000)
    tombstoneNote(doc, recent, 9000)

    const purged = purgeOldTombstones(doc, 10_000, 5_000) // now=10000, retention=5000
    expect(purged).toBe(1)
    expect(readNoteMeta(doc, old)).toBeUndefined()
    expect(readNoteMeta(doc, recent)?.deleted).toBe(true)
  })

  it('benchmark (P2-3): 1000-note index doc encode size + reload time stays within the "instant open" budget', () => {
    const doc = createIndexDoc()
    const N = 1000
    for (let i = 0; i < N; i++) {
      upsertNoteMeta(doc, newNoteId(), {
        title: `Note ${i} — some title text for the list row`,
        createdAt: i,
        updatedAt: i,
        pinned: i % 50 === 0,
        tags: i % 3 === 0 ? ['work'] : [],
        deleted: i % 7 === 0,
        deletedAt: i % 7 === 0 ? i : undefined,
      })
    }
    const update = Y.encodeStateAsUpdateV2(doc)

    const t0 = performance.now()
    const reloaded = new Y.Doc()
    Y.applyUpdateV2(reloaded, update)
    const live = listLiveNotes(reloaded)
    const ms = performance.now() - t0

    // eslint-disable-next-line no-console
    console.log(
      `[bench] index doc N=${N}: encoded=${(update.length / 1024).toFixed(1)}KB, reload+list=${ms.toFixed(1)}ms, live=${live.length}`,
    )

    expect(update.length).toBeGreaterThan(0)
    expect(ms).toBeLessThan(300) // M5 "menu-bar instant open" budget — generous headroom for CI
  })
})
