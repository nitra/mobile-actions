import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exec } from './exec.mjs'
import { config } from './mobile-config.mjs'
import { buildPlist } from './plist.mjs'
import { checkInputs, loadInputs, NAMES } from './verify-ios-signing-inputs.mjs'

const UUID = '12345678-1234-1234-1234-123456789abc'

describe('iOS signing inputs', () => {
  let root, values
  const pinned = config.apple.certificateSha256

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'inputs-'))
    const file = name => join(root, name)
    const openssl = (...args) => execFileSync('openssl', args, { stdio: 'pipe' })
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Fixture',
      '-keyout', file('key.pem'), '-out', file('cert.pem'))
    openssl('pkcs12', '-export', '-inkey', file('key.pem'), '-in', file('cert.pem'), '-out', file('identity.p12'),
      '-passout', 'pass:fixture')
    const der = openssl('x509', '-in', file('cert.pem'), '-outform', 'DER')
    config.apple.certificateSha256 = createHash('sha256').update(der).digest('hex')
    writeFileSync(file('profile.plist'), buildPlist({
      UUID,
      DeveloperCertificates: [der],
      ExpirationDate: new Date('2099-01-01T00:00:00Z'),
      Entitlements: {
        'application-identifier': `${config.apple.teamId}.${config.appId}`,
        'aps-environment': 'production',
        'get-task-allow': false
      }
    }))
    openssl('cms', '-sign', '-binary', '-in', file('profile.plist'), '-signer', file('cert.pem'), '-inkey', file('key.pem'),
      '-outform', 'DER', '-nodetach', '-out', file('profile.mobileprovision'))
    values = {
      [NAMES[0]]: readFileSync(file('identity.p12')).toString('base64'),
      [NAMES[1]]: 'fixture',
      [NAMES[2]]: readFileSync(file('profile.mobileprovision')).toString('base64')
    }
  }, 60_000)

  afterAll(() => {
    config.apple.certificateSha256 = pinned
    rmSync(root, { recursive: true, force: true })
  })

  test('reads only the named signing values', () => {
    expect(loadInputs({ ...values, UNRELATED_SECRET: 'not-read' })).toEqual(values)
    expect(() => loadInputs({ [NAMES[0]]: values[NAMES[0]] })).toThrow('Missing iOS signing inputs')
  })

  test('accepts a matching key, certificate and profile', () => {
    expect(checkInputs(values)).toBe(UUID)
  })

  test('rejects an expired profile', () => {
    expect(() => checkInputs(values, { now: new Date('2100-01-01T00:00:00Z') })).toThrow('does not match')
  })

  test('signing tools do not inherit CI tokens', () => {
    process.env.INFISICAL_TOKEN = 'secret'
    process.env.MOBILE_GCS_ACCESS_TOKEN = 'secret'
    const environments = []
    try {
      checkInputs(values, { run: (command, args, options) => (environments.push(options.env), exec(command, args, options)) })
    } finally {
      delete process.env.INFISICAL_TOKEN
      delete process.env.MOBILE_GCS_ACCESS_TOKEN
    }
    expect(environments.length).toBeGreaterThan(0)
    expect(environments.every(env => !env.INFISICAL_TOKEN && !env.MOBILE_GCS_ACCESS_TOKEN)).toBe(true)
  })

  test('rejects a wrong password, certificate or profile', () => {
    expect(() => checkInputs({ ...values, [NAMES[1]]: 'incorrect' })).toThrow('Could not validate')
    expect(() => checkInputs({ ...values, [NAMES[2]]: Buffer.from('invalid').toString('base64') })).toThrow(
      'Could not validate'
    )
    const current = config.apple.certificateSha256
    config.apple.certificateSha256 = '0'.repeat(64)
    try {
      expect(() => checkInputs(values)).toThrow('does not match pinned')
    } finally {
      config.apple.certificateSha256 = current
    }
  })
})
