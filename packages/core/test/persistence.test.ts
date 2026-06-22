import { describe, it, expect } from 'vitest'
import * as Y from 'yjs'
import {
  createNoteDoc,
  appendParagraph,
  appendTaskItem,
  appendImage,
  collectBlobRefs,
  deriveTitle,
  createIndexDoc,
  upsertNoteMeta,
  listLiveNotes,
  readNoteMeta,
  tombstoneNote,
  newNoteId,
  encryptBlob,
  decryptBlob,
  blobRefFromEnvelope,
} from '../src/index.js'

const enc = new TextEncoder()

/**
 * Calibration for the desktop app's persistence model (apps/desktop): the Rust side
 * stores OPAQUE `Y.encodeStateAsUpdate(doc)` bytes per note + per index, and on load
 * does `Y.applyUpdate(freshDoc, bytes)`. These tests prove that contract preserves the
 * observable note across save→load, that "save full state each time" is sound, and that
 * an encrypted image survives the round-trip and still decrypts (ties persistence to D3).
 */

/** Simulate Rust: encode -> (write bytes to disk) -> read bytes -> decode into a fresh doc. */
function persistRoundTrip(doc: Y.Doc): Y.Doc {
  const bytes = Y.encodeStateAsUpdate(doc) // what save_note/save_index writes
  const reloaded = createNoteDocLike(doc)
  Y.applyUpdate(reloaded, bytes) // what load_note/load_index applies
  return reloaded
}
function createNoteDocLike(_doc: Y.Doc): Y.Doc {
  return new Y.Doc()
}

describe('persistence model (desktop app) — encode/save → load/decode round-trip', () => {
  it('a note (paragraph + checklist) survives a full-state round-trip', () => {
    const doc = createNoteDoc()
    appendParagraph(doc, 'Buy groceries')
    appendTaskItem(doc, '牛奶', false)
    appendTaskItem(doc, '鸡蛋', true)

    const reloaded = persistRoundTrip(doc)
    expect(deriveTitle(reloaded)).toBe('Buy groceries')
    expect(reloaded.getXmlFragment('body').toString()).toBe(doc.getXmlFragment('body').toString())
    expect(Y.encodeStateVector(reloaded)).toEqual(Y.encodeStateVector(doc))
  })

  it('an encrypted image survives the round-trip and still decrypts (persistence × D3)', () => {
    const png = enc.encode('PNG bytes of a sticky note photo 📷')
    const env = encryptBlob(png)
    const doc = createNoteDoc()
    appendParagraph(doc, 'with a photo')
    appendImage(doc, blobRefFromEnvelope(env, { mime: 'image/png', size: png.length }))

    const reloaded = persistRoundTrip(doc) // note doc bytes persisted (blob ciphertext stored separately)
    const refs = collectBlobRefs(reloaded)
    expect(refs).toHaveLength(1)
    const ref = refs[0]!
    expect(ref.blobId).toBe(env.blobId)
    // the disk only held env.ciphertext; the key rode inside the (persisted) note doc
    expect(decryptBlob(env.ciphertext, ref.blobKey, ref.nonce)).toEqual(png)
  })

  it('"save full state each time" is sound: reloading the latest snapshot equals the live doc after many edits', () => {
    const doc = createNoteDoc()
    for (let i = 0; i < 30; i++) appendParagraph(doc, `line ${i}`)
    appendTaskItem(doc, 'done?', true)
    // edit existing content too
    appendParagraph(doc, 'final')

    const reloaded = persistRoundTrip(doc)
    expect(reloaded.getXmlFragment('body').toString()).toBe(doc.getXmlFragment('body').toString())
    expect(Y.encodeStateAsUpdate(reloaded).length).toBeGreaterThan(0)
  })

  it('index doc round-trips: live notes, meta (title/color/pinned) and tombstones preserved', () => {
    const index = createIndexDoc()
    const a = newNoteId()
    const b = newNoteId()
    const c = newNoteId()
    upsertNoteMeta(index, a, { title: 'A', createdAt: 1, updatedAt: 3, pinned: true, color: 'mint', tags: [], deleted: false })
    upsertNoteMeta(index, b, { title: 'B', createdAt: 2, updatedAt: 2, pinned: false, color: 'rose', tags: [], deleted: false })
    upsertNoteMeta(index, c, { title: 'C', createdAt: 1, updatedAt: 1, pinned: false, color: 'sky', tags: [], deleted: false })
    tombstoneNote(index, c, 9)

    const reloaded = persistRoundTrip(index)
    const live = listLiveNotes(reloaded)
    expect(live.map((n) => n.id)).toEqual([a, b]) // pinned A first, then B
    expect(readNoteMeta(reloaded, a)).toMatchObject({ title: 'A', pinned: true, color: 'mint' })
    expect(readNoteMeta(reloaded, c)?.deleted).toBe(true)
  })

  it('incremental edits after a reload still converge with the original (no corruption across a save/load cycle)', () => {
    const doc = createNoteDoc()
    appendParagraph(doc, 'start')
    const reloaded = persistRoundTrip(doc)
    // both sides edit independently after the "load", then exchange (e.g. another device / window)
    appendParagraph(doc, 'from original')
    appendParagraph(reloaded, 'from reloaded')
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(reloaded))
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(doc))
    expect(reloaded.getXmlFragment('body').toString()).toBe(doc.getXmlFragment('body').toString())
  })
})
