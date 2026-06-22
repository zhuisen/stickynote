import { v7 as uuidv7 } from 'uuid'

/**
 * ID scheme (00-decisions S1): note ID = UUIDv7 (time-ordered, good for index
 * sort locality); index doc ID = a separate random UUIDv7 stored in group meta,
 * decoupled from any group-key derivation (S1 review fix). Device IDs likewise.
 */
export function newNoteId(): string {
  return uuidv7()
}

export function newIndexDocId(): string {
  return uuidv7()
}

export function newDeviceId(): string {
  return uuidv7()
}
