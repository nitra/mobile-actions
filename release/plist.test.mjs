import { expect, test } from 'bun:test'
import { buildPlist, parsePlist } from './plist.mjs'

// Written by Python's plistlib in binary format, an implementation independent of this reader.
const BINARY = 'YnBsaXN0MDDZAQIDBAUGBwgJCgsMIyQlJicoVG5hbWVVYXNjaWlUbGlzdFRmbGFnU29mZlVyYXRpb1R3aGVuU3Jhd1ZuZXN0ZWRqBBcEMARBBEIEPgRBBEMEPQQ+BDpfECh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4rxAWDQ4PEBESExQVFhcYGRobHB0eHyAhIhAAEAEQAhADEAQQBRAGEAcQCBAJEAoQCxAMEA0QDhAPEBAQERASEBMT//////////sSAAERcAkIIz/4AAAAAAAAM0HnCqtgAAAASAABYmluYXJ50SkqUWGhK9EsLVFiUWMACAAbACAAJgArADAANAA6AD8AQwBKAF8AigCjAKUApwCpAKsArQCvALEAswC1ALcAuQC7AL0AvwDBAMMAxQDHAMkAywDUANkA2gDbAOQA7QD2APkA+wD9AQABAgAAAAAAAAIBAAAAAAAAAC4AAAAAAAAAAAAAAAAAAAEE'

const value = {
  name: 'Застосунок',
  ascii: 'x'.repeat(40),
  list: [...Array(20).keys(), -5, 70000],
  flag: true,
  off: false,
  ratio: 1.5,
  when: new Date('2099-01-01T00:00:00Z'),
  raw: Buffer.from('\x00\x01binary'),
  nested: { a: [{ b: 'c' }] }
}

test('reads a binary property list', () => {
  expect(parsePlist(Buffer.from(BINARY, 'base64'))).toEqual(value)
})

test('writes XML that reads back unchanged, with markup escaped', () => {
  const data = { ...value, markup: 'a <b> & "c"' }
  expect(parsePlist(Buffer.from(buildPlist(data)))).toEqual(data)
})

test('rejects damaged input', () => {
  for (const text of ['', '<plist><dict><key>a</key></dict></plist>', '<plist><string>a</plist>', 'bplist00']) {
    expect(() => parsePlist(Buffer.from(text))).toThrow()
  }
})
