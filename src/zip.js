// Minimal ZIP reader/writer for theme packages (store + deflate, no zip64).
import { deflateRawSync, inflateRawSync } from 'node:zlib'

export function zip(files) {
  const locals = []
  const central = []
  let offset = 0
  for (const [path, content] of files) {
    const name = Buffer.from(path)
    const data = deflateRawSync(content)
    const meta = Buffer.alloc(26)
    meta.writeUInt16LE(20, 0) // version needed
    meta.writeUInt16LE(0x800, 2) // UTF-8 names
    meta.writeUInt16LE(8, 4) // deflate
    meta.writeUInt32LE(0x00210000, 6) // 1980-01-01
    meta.writeUInt32LE(Bun.hash.crc32(content) >>> 0, 10)
    meta.writeUInt32LE(data.length, 14)
    meta.writeUInt32LE(content.length, 18)
    meta.writeUInt16LE(name.length, 22)
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), meta, name, data])
    const entry = Buffer.alloc(46)
    entry.write('PK\x01\x02', 'latin1')
    entry.writeUInt16LE(20, 4)
    meta.copy(entry, 6, 0, 24)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(offset, 42)
    central.push(entry, name)
    locals.push(local)
    offset += local.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.write('PK\x05\x06', 'latin1')
  end.writeUInt16LE(files.size, 8)
  end.writeUInt16LE(files.size, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

export function unzip(buffer, { maxFiles = 200, maxFileSize = 2 * 1024 * 1024, maxTotal = 8 * 1024 * 1024 } = {}) {
  const data = Buffer.from(buffer)
  const end = data.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'))
  if (end < 0 || end + 22 > data.length) throw new Error('Not a ZIP file')
  const count = data.readUInt16LE(end + 10)
  if (count > maxFiles) throw new Error(`ZIP has too many entries (max ${maxFiles})`)
  let at = data.readUInt32LE(end + 16)
  let total = 0
  const files = new Map()
  for (let i = 0; i < count; i++) {
    if (at + 46 > data.length || data.readUInt32LE(at) !== 0x02014b50) throw new Error('Corrupt ZIP directory')
    const flags = data.readUInt16LE(at + 8)
    const method = data.readUInt16LE(at + 10)
    const size = data.readUInt32LE(at + 20)
    const nameLength = data.readUInt16LE(at + 28)
    const skip = nameLength + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32)
    const local = data.readUInt32LE(at + 42)
    const path = data.toString('utf8', at + 46, at + 46 + nameLength)
    at += 46 + skip
    if (path.endsWith('/')) continue
    if (flags & 1) throw new Error('Encrypted ZIP files are not supported')
    if (method !== 0 && method !== 8) throw new Error(`Unsupported compression in "${path}"`)
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28)
    const raw = data.subarray(start, start + size)
    let content
    try {
      content = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: maxFileSize })
    } catch {
      throw new Error(`"${path}" is corrupt or larger than ${maxFileSize} bytes`)
    }
    total += content.length
    if (content.length > maxFileSize || total > maxTotal) throw new Error('ZIP contents are too large')
    files.set(path, Buffer.from(content))
  }
  return files
}
