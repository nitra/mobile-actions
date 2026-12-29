import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'

const END = 0x06054b50
const CENTRAL = 0x02014b50

function read(fd, position, length) {
  const buffer = Buffer.alloc(length)
  if (readSync(fd, buffer, 0, length, position) !== length) throw new Error('Truncated zip archive')
  return buffer
}

/** Read the single entry with this exact name; duplicates and zip64 are rejected. */
export function readZipEntry(path, name) {
  const fd = openSync(path, 'r')
  try {
    const { size } = fstatSync(fd)
    const tail = read(fd, Math.max(0, size - 65_557), Math.min(size, 65_557))
    const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    if (end < 0 || end + 22 > tail.length || tail.readUInt32LE(end) !== END) throw new Error('Not a zip archive')
    const count = tail.readUInt16LE(end + 10)
    const length = tail.readUInt32LE(end + 12)
    const offset = tail.readUInt32LE(end + 16)
    if (count === 0xffff || offset === 0xffffffff) throw new Error('Unsupported zip64 archive')
    const directory = read(fd, offset, length)
    const found = []
    let position = 0
    for (let index = 0; index < count; index++) {
      if (directory.readUInt32LE(position) !== CENTRAL) throw new Error('Invalid zip directory')
      const nameLength = directory.readUInt16LE(position + 28)
      if (directory.toString('utf8', position + 46, position + 46 + nameLength) === name) {
        found.push({
          method: directory.readUInt16LE(position + 10),
          compressed: directory.readUInt32LE(position + 20),
          header: directory.readUInt32LE(position + 42)
        })
      }
      position += 46 + nameLength + directory.readUInt16LE(position + 30) + directory.readUInt16LE(position + 32)
    }
    if (found.length !== 1) throw new Error(`Archive must contain exactly one ${name}`)
    const [{ method, compressed, header }] = found
    const local = read(fd, header, 30)
    const data = read(fd, header + 30 + local.readUInt16LE(26) + local.readUInt16LE(28), compressed)
    if (method === 0) return data
    if (method === 8) return inflateRawSync(data, { maxOutputLength: 16 * 1024 * 1024 })
    throw new Error('Unsupported zip compression')
  } finally {
    closeSync(fd)
  }
}
