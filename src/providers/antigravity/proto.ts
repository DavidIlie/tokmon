// Minimal protobuf wire-format reader for Antigravity's local stores.
// Ported from pingdotgg/t3code apps/server/src/provider/Drivers/antigravityUsageReader.ts (MIT).

export type FieldValue = number | bigint | Uint8Array
export type Fields = Map<number, FieldValue[]>

const utf8 = new TextDecoder('utf-8', { fatal: false })

/**
 * Decodes one message level. Length-delimited fields outside `wanted` are
 * skipped without copying, which keeps multi-megabyte blobs cheap to scan.
 * Throws on malformed input so a corrupt row never yields plausible numbers.
 */
export function readFields(bytes: Uint8Array, wanted?: ReadonlySet<number>): Fields {
  let offset = 0
  const result: Fields = new Map()
  const varint = (): number | bigint => {
    const first = bytes[offset++]
    if (first === undefined) throw new Error('Invalid protobuf varint')
    if (first < 128) return first
    let value = BigInt(first & 127)
    for (let shift = 7n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++]
      if (byte === undefined || (shift === 63n && byte > 1)) throw new Error('Invalid protobuf varint')
      value |= BigInt(byte & 127) << shift
      if (byte < 128) return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value)
    }
    throw new Error('Invalid protobuf varint')
  }
  while (offset < bytes.length) {
    const tag = varint()
    if (typeof tag !== 'number') throw new Error('Invalid protobuf field')
    const number = Math.floor(tag / 8)
    const wire = tag % 8
    if (number === 0) throw new Error('Invalid protobuf field')
    let value: FieldValue
    if (wire === 0) {
      value = varint()
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4
      if (typeof length !== 'number') throw new Error('Invalid protobuf field length')
      if (length > bytes.length - offset) throw new Error('Truncated protobuf field')
      if (wire !== 2 || (wanted !== undefined && !wanted.has(number))) {
        offset += length
        continue
      }
      value = bytes.subarray(offset, offset + length)
      offset += length
    } else {
      throw new Error('Unsupported protobuf wire type')
    }
    if (wanted !== undefined && !wanted.has(number)) continue
    const entries = result.get(number)
    if (entries === undefined) result.set(number, [value])
    else entries.push(value)
  }
  return result
}

/** Like readFields, but returns null instead of throwing. */
export function tryReadFields(bytes: Uint8Array, wanted?: ReadonlySet<number>): Fields | null {
  try { return readFields(bytes, wanted) } catch { return null }
}

export const numberAt = (value: Fields, key: number): number => {
  const entry = value.get(key)?.[0]
  return typeof entry === 'number' ? entry : 0
}

export const bytesAt = (value: Fields, key: number): Uint8Array | undefined => {
  const entry = value.get(key)?.[0]
  return entry instanceof Uint8Array ? entry : undefined
}

export const nested = (value: Fields, key: number, wanted?: ReadonlySet<number>): Fields => {
  const bytes = bytesAt(value, key)
  return bytes === undefined ? new Map() : readFields(bytes, wanted)
}

export const textAt = (value: Fields, key: number): string => {
  const bytes = bytesAt(value, key)
  return bytes === undefined ? '' : utf8.decode(bytes).trim()
}

/** google.protobuf.Timestamp {1: seconds, 2: nanos} → epoch ms, or null when unset. */
export const timestampMs = (value: Fields): number | null => {
  const seconds = numberAt(value, 1)
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null
}
