/** Property lists: reads XML and binary (bplist00), writes XML. */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const APPLE_EPOCH = Date.UTC(2001, 0, 1)

const unescape = text =>
  text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_all, name) => {
    if (name[0] !== '#') return ENTITIES[name]
    return String.fromCodePoint(name[1] === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1)))
  })

function parseXml(source) {
  const text = source.replace(/<\?xml[^>]*\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->/g, '')
  const tag = /\s*<(\/?)([a-z]+)(?:\s[^>]*?)?(\/?)>/y
  const next = () => {
    const match = tag.exec(text)
    if (!match) throw new Error('Invalid property list')
    return { closing: match[1] === '/', name: match[2], empty: match[3] === '/' }
  }
  const body = name => {
    const end = text.indexOf(`</${name}>`, tag.lastIndex)
    if (end < 0) throw new Error('Invalid property list')
    const value = text.slice(tag.lastIndex, end)
    if (value.includes('<')) throw new Error('Unsupported property list markup')
    tag.lastIndex = end + name.length + 3
    return unescape(value)
  }
  const value = ({ name, empty, closing }, depth) => {
    if (closing || depth > 64) throw new Error('Invalid property list')
    const content = () => (empty ? '' : body(name))
    switch (name) {
      case 'true':
      case 'false':
        if (!empty) body(name)
        return name === 'true'
      case 'string':
        return content()
      case 'integer':
      case 'real': {
        const number = Number(content().trim())
        if (Number.isNaN(number)) throw new Error('Invalid property list number')
        return number
      }
      case 'date':
        return new Date(content().trim())
      case 'data':
        return Buffer.from(content().replace(/\s+/g, ''), 'base64')
      case 'array': {
        const items = []
        if (empty) return items
        for (let item = next(); !(item.closing && item.name === 'array'); item = next()) items.push(value(item, depth + 1))
        return items
      }
      case 'dict': {
        const entries = []
        if (empty) return {}
        for (let key = next(); !(key.closing && key.name === 'dict'); key = next()) {
          if (key.name !== 'key' || key.closing) throw new Error('Invalid property list dictionary')
          const label = key.empty ? '' : body('key')
          entries.push([label, value(next(), depth + 1)])
        }
        return Object.fromEntries(entries)
      }
      default:
        throw new Error(`Unsupported property list element ${name}`)
    }
  }
  const root = next()
  if (root.name !== 'plist') return value(root, 0)
  return value(next(), 0)
}

function parseBinary(buffer) {
  if (buffer.length < 40) throw new Error('Invalid property list')
  const trailer = buffer.subarray(buffer.length - 32)
  const offsetSize = trailer[6]
  const refSize = trailer[7]
  const count = Number(trailer.readBigUInt64BE(8))
  const top = Number(trailer.readBigUInt64BE(16))
  const table = Number(trailer.readBigUInt64BE(24))
  const uint = (position, size) => {
    let result = 0
    for (let index = 0; index < size; index++) {
      if (position + index >= buffer.length) throw new Error('Truncated property list')
      result = result * 256 + buffer[position + index]
    }
    return result
  }
  const slice = (start, length) => {
    if (start + length > buffer.length) throw new Error('Truncated property list')
    return buffer.subarray(start, start + length)
  }
  const object = (reference, depth) => {
    if (reference >= count || depth > 64) throw new Error('Invalid property list')
    let position = uint(table + reference * offsetSize, offsetSize)
    const marker = uint(position++, 1)
    const kind = marker >> 4
    let length = marker & 0x0f
    if (marker === 0x00) return null
    if (marker === 0x08 || marker === 0x09) return marker === 0x09
    if (kind === 0x1) {
      const bytes = slice(position, 2 ** length)
      return bytes.length === 8 ? Number(bytes.readBigInt64BE()) : uint(position, bytes.length)
    }
    if (marker === 0x22) return slice(position, 4).readFloatBE()
    if (marker === 0x23) return slice(position, 8).readDoubleBE()
    if (marker === 0x33) return new Date(APPLE_EPOCH + slice(position, 8).readDoubleBE() * 1000)
    if (length === 0x0f) {
      const size = 2 ** (uint(position++, 1) & 0x0f)
      length = uint(position, size)
      position += size
    }
    if (kind === 0x4) return Buffer.from(slice(position, length))
    if (kind === 0x5) return slice(position, length).toString('latin1')
    if (kind === 0x6) return Buffer.from(slice(position, length * 2)).swap16().toString('utf16le')
    const child = index => object(uint(position + index * refSize, refSize), depth + 1)
    if (kind === 0xa) return Array.from({ length }, (_, index) => child(index))
    if (kind === 0xd) return Object.fromEntries(Array.from({ length }, (_, index) => [child(index), child(length + index)]))
    throw new Error('Unsupported property list object')
  }
  return object(top, 0)
}

export function parsePlist(data) {
  const buffer = Buffer.from(data)
  return buffer.subarray(0, 8).toString('latin1') === 'bplist00' ? parseBinary(buffer) : parseXml(buffer.toString('utf8'))
}

const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function element(value) {
  if (typeof value === 'boolean') return `<${value}/>`
  if (typeof value === 'string') return `<string>${escape(value)}</string>`
  if (Number.isInteger(value)) return `<integer>${value}</integer>`
  if (typeof value === 'number') return `<real>${value}</real>`
  if (value instanceof Date) return `<date>${value.toISOString().replace(/\.\d{3}Z$/, 'Z')}</date>`
  if (Buffer.isBuffer(value)) return `<data>${value.toString('base64')}</data>`
  if (Array.isArray(value)) return `<array>${value.map(element).join('\n')}</array>`
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).map(([key, item]) => `<key>${escape(key)}</key>${element(item)}`)
    return `<dict>${entries.join('\n')}</dict>`
  }
  throw new Error('Unsupported property list value')
}

export function buildPlist(value) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    `<plist version="1.0">\n${element(value)}\n</plist>\n`
  )
}
