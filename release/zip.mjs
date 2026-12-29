import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'

const END = 0x06054b50
const CENTRAL = 0x02014b50

// zlib.crc32 needs Node 22; the store and macOS jobs use whatever Node the runner has.
const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})

function crc32(data) {
  let crc = 0xffffffff
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function read(fd, position, length) {
  const buffer = Buffer.alloc(length)
  if (readSync(fd, buffer, 0, length, position) !== length) throw new Error('Truncated zip archive')
  return buffer
}

/** Central directory entries of an open archive; zip64 is rejected. */
function directoryOf(fd) {
  const { size } = fstatSync(fd)
  const tail = read(fd, Math.max(0, size - 65_557), Math.min(size, 65_557))
  const end = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0 || end + 22 > tail.length || tail.readUInt32LE(end) !== END) throw new Error('Not a zip archive')
  const count = tail.readUInt16LE(end + 10)
  const length = tail.readUInt32LE(end + 12)
  const offset = tail.readUInt32LE(end + 16)
  if (count === 0xffff || offset === 0xffffffff) throw new Error('Unsupported zip64 archive')
  const directory = read(fd, offset, length)
  const entries = []
  let position = 0
  for (let index = 0; index < count; index++) {
    if (directory.readUInt32LE(position) !== CENTRAL) throw new Error('Invalid zip directory')
    const nameLength = directory.readUInt16LE(position + 28)
    entries.push({
      name: directory.toString('utf8', position + 46, position + 46 + nameLength),
      method: directory.readUInt16LE(position + 10),
      crc: directory.readUInt32LE(position + 16),
      compressed: directory.readUInt32LE(position + 20),
      size: directory.readUInt32LE(position + 24),
      mode: directory.readUInt32LE(position + 38) >>> 16,
      header: directory.readUInt32LE(position + 42)
    })
    position += 46 + nameLength + directory.readUInt16LE(position + 30) + directory.readUInt16LE(position + 32)
  }
  return entries
}

function contents(fd, { method, compressed, header, size, crc }) {
  const local = read(fd, header, 30)
  const data = read(fd, header + 30 + local.readUInt16LE(26) + local.readUInt16LE(28), compressed)
  let result
  if (method === 0) result = data
  else if (method === 8) result = inflateRawSync(data, { maxOutputLength: Math.max(size, 1) })
  else throw new Error('Unsupported zip compression')
  if (result.length !== size || crc32(result) !== crc) throw new Error('Corrupted zip entry')
  return result
}

/** Run `use(entries, read)` over an archive. */
export function withZip(path, use) {
  const fd = openSync(path, 'r')
  try {
    return use(directoryOf(fd), entry => contents(fd, entry))
  } finally {
    closeSync(fd)
  }
}

/** Read the single entry with this exact name; duplicates are rejected. */
export function readZipEntry(path, name) {
  return withZip(path, (entries, readEntry) => {
    const found = entries.filter(entry => entry.name === name)
    if (found.length !== 1) throw new Error(`Archive must contain exactly one ${name}`)
    return readEntry(found[0])
  })
}
