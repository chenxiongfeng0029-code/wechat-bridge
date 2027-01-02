// Keep Node built-ins out of qr.ts, which also runs in Orca's components panel.
import { crc32, deflateSync } from 'node:zlib'
import type { QrMatrix } from './qr.ts'

function chunk(type: string, data: Buffer): Buffer {
  const bytes = Buffer.alloc(12 + data.length)
  bytes.writeUInt32BE(data.length, 0)
  bytes.write(type, 4, 4, 'ascii')
  data.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}

/** 8-bit grayscale, four white modules on every edge, no interpolation. */
export function renderQrPng(qr: QrMatrix): Buffer {
  const scale = 20
  const quiet = 4
  const size = (qr.size + 2 * quiet) * scale
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8

  const pixels = Buffer.alloc(size * (size + 1), 255)
  for (let y = 0; y < size; y++) {
    const offset = y * (size + 1)
    pixels[offset] = 0 // PNG filter None
    const row = qr.modules[Math.floor(y / scale) - quiet]
    if (!row) continue
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue
      const start = offset + 1 + (x + quiet) * scale
      pixels.fill(0, start, start + scale)
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0))
  ])
}
