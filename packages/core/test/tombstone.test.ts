import { describe, it, expect } from 'vitest'
import * as Y from 'yjs'
import { createIndexDoc, upsertNoteMeta, tombstoneNote, listLiveNotes, readNoteMeta } from '../src/indexDoc.js'

describe('indexDoc tombstone is grow-only (cross-model review P0-1: note resurrection)', () => {
  it('a later upsert with deleted:false cannot un-delete a tombstoned note', () => {
    const doc = createIndexDoc()
    upsertNoteMeta(doc, 'n1', { title: 'note', createdAt: 1, updatedAt: 1 })
    tombstoneNote(doc, 'n1', 1000)
    // a stale `deleted:false` (e.g. an old seed) arriving with a HIGHER Yjs clock must still lose
    upsertNoteMeta(doc, 'n1', { title: 'note', updatedAt: 2, deleted: false })
    expect(readNoteMeta(doc, 'n1')?.deleted).toBe(true)
    expect(listLiveNotes(doc).find((n) => n.id === 'n1')).toBeUndefined()
  })

  it('cross-device: A re-seeds shared meta while B deletes → both converge to deleted', () => {
    const a = createIndexDoc()
    const b = createIndexDoc()
    upsertNoteMeta(a, 'n', { title: 't', createdAt: 1, updatedAt: 1 })
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a)) // B has the note too

    tombstoneNote(b, 'n', 5000) // B deletes
    upsertNoteMeta(a, 'n', { title: 't', updatedAt: 9 }) // A's startup seed — NO `deleted` field (the fix)

    Y.applyUpdate(a, Y.encodeStateAsUpdate(b)) // merge both directions
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))

    expect(readNoteMeta(a, 'n')?.deleted).toBe(true)
    expect(readNoteMeta(b, 'n')?.deleted).toBe(true)
    expect(listLiveNotes(a)).toHaveLength(0)
    expect(listLiveNotes(b)).toHaveLength(0)
  })
})
