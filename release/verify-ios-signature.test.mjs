import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeZip } from '../tests/zip-fixture.mjs'
import { config } from './mobile-config.mjs'
import { buildPlist } from './plist.mjs'
import { verifyIosSignature } from './verify-ios-signature.mjs'

const certificate = Buffer.from('disposable test certificate')
const fingerprint = createHash('sha256').update(certificate).digest('hex')
const info = { name: 'Payload/App.app/Info.plist', data: buildPlist({ CFBundleIdentifier: config.appId }) }

function createIpa(extra = []) {
  const path = join(mkdtempSync(join(tmpdir(), 'signed-')), 'app.ipa')
  writeZip(path, [info, ...extra])
  return path
}

function codesign({ debuggable = false } = {}) {
  const calls = []
  const run = (_command, args) => {
    calls.push(args)
    const prefix = args.find(arg => arg.startsWith('--extract-certificates='))?.split('=')[1]
    if (prefix) writeFileSync(`${prefix}0`, certificate)
    const entitlements = {
      'application-identifier': `${config.apple.teamId}.${config.appId}`,
      'com.apple.developer.team-identifier': config.apple.teamId,
      'aps-environment': 'production',
      'get-task-allow': debuggable
    }
    return { stdout: args.includes('--entitlements') ? Buffer.from(buildPlist(entitlements)) : Buffer.alloc(0) }
  }
  return { calls, run }
}

test('requires the pinned certificate and production entitlements', () => {
  const { calls, run } = codesign()
  verifyIosSignature(createIpa(), fingerprint, { run })
  expect(calls[0]).toContain('--verify')
  expect(() => verifyIosSignature(createIpa(), '0'.repeat(64), { run })).toThrow('fingerprint')
  expect(() => verifyIosSignature(createIpa(), fingerprint, { run: codesign({ debuggable: true }).run })).toThrow(
    'entitlements'
  )
})

test('rejects a failed codesign check', () => {
  const run = () => {
    throw new Error('codesign failed')
  }
  expect(() => verifyIosSignature(createIpa(), fingerprint, { run })).toThrow('signature verification')
})

test.skipIf(process.platform !== 'darwin')('the real codesign rejects an unsigned app', () => {
  expect(() => verifyIosSignature(createIpa(), fingerprint)).toThrow('signature verification')
})

test('rejects symlinks, traversal and duplicates before codesign runs', () => {
  for (const extra of [
    { name: 'Payload/App.app/link', data: '../../outside', mode: 0o120777 },
    { name: 'Payload/App.app/../../escape', data: 'x' },
    { name: '/absolute', data: 'x' },
    info
  ]) {
    const { calls, run } = codesign()
    expect(() => verifyIosSignature(createIpa([extra]), fingerprint, { run })).toThrow(/Unsafe|oversized/)
    expect(calls).toEqual([])
  }
})
