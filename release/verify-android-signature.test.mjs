import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifySignature } from './verify-android-signature.mjs'

const fingerprintOf = path => createHash('sha256').update(new X509Certificate(readFileSync(path)).raw).digest('hex')

describe('AAB signature', () => {
  let root, signed, unsigned, cert, otherCert

  const tool = (command, args) => execFileSync(command, args, { cwd: root, stdio: 'pipe' })

  function makeKey(alias) {
    const store = join(root, `${alias}.p12`)
    const pem = join(root, `${alias}.pem`)
    tool('keytool', ['-genkeypair', '-alias', alias, '-keystore', store, '-storetype', 'PKCS12',
      '-storepass', 'test-password', '-keypass', 'test-password', '-keyalg', 'RSA', '-keysize', '2048',
      '-validity', '365', '-dname', `CN=${alias}`])
    tool('keytool', ['-exportcert', '-rfc', '-alias', alias, '-keystore', store, '-storepass', 'test-password', '-file', pem])
    return { store, pem }
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'signature-'))
    const key = makeKey('upload')
    cert = key.pem
    otherCert = makeKey('other').pem
    writeFileSync(join(root, 'AndroidManifest.xml'), 'synthetic manifest')
    unsigned = join(root, 'unsigned.aab')
    signed = join(root, 'signed.aab')
    tool('jar', ['--create', '--no-manifest', '--file', unsigned, 'AndroidManifest.xml'])
    copyFileSync(unsigned, signed)
    tool('jarsigner', ['-keystore', key.store, '-storepass', 'test-password', signed, 'upload'])
  }, 60_000)

  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test('accepts a signed bundle with the pinned certificate', () => {
    verifySignature(signed, cert, fingerprintOf(cert))
  }, 30_000)

  test('signing tools do not inherit Infisical or OIDC credentials', () => {
    const names = ['INFISICAL_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL']
    for (const name of names) process.env[name] = 'test'
    try {
      verifySignature(signed, cert, fingerprintOf(cert), {
        run: (_command, _args, { env }) => {
          for (const name of names) expect(env[name]).toBeUndefined()
          return 'jar verified.'
        }
      })
    } finally {
      for (const name of names) delete process.env[name]
    }
  })

  test('rejects unsigned bundles, a wrong fingerprint and a foreign certificate', () => {
    expect(() => verifySignature(unsigned, cert, fingerprintOf(cert))).toThrow()
    expect(() => verifySignature(signed, cert, '0'.repeat(64))).toThrow('pinned fingerprint')
    expect(() => verifySignature(signed, otherCert, fingerprintOf(otherCert))).toThrow()
  }, 30_000)

  test('rejects an unsigned entry added after signing', () => {
    const modified = join(root, 'modified.aab')
    copyFileSync(signed, modified)
    writeFileSync(join(root, 'unverified.txt'), 'modified after signing')
    tool('jar', ['--update', '--no-manifest', '--file', modified, 'unverified.txt'])
    expect(() => verifySignature(modified, cert, fingerprintOf(cert))).toThrow()
  }, 30_000)
})
