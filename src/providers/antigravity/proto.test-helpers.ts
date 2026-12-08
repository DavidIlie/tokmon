// Test-only protobuf encoder for fixtures.

export function varint(value: number): Buffer {
  const bytes: number[] = []
  let v = BigInt(value)
  do {
    let byte = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) byte |= 0x80
    bytes.push(byte)
  } while (v > 0n)
  return Buffer.from(bytes)
}

export function varintField(field: number, value: number): Buffer {
  return Buffer.concat([varint(field * 8), varint(value)])
}

export function bytesField(field: number, value: string | Uint8Array): Buffer {
  const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value)
  return Buffer.concat([varint(field * 8 + 2), varint(data.length), data])
}

export const message = (...parts: Buffer[]): Buffer => Buffer.concat(parts)
export const timestamp = (seconds: number): Buffer => varintField(1, seconds)
