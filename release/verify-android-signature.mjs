#!/usr/bin/env node
/** Verify every signed AAB entry against a pinned Play upload certificate. */
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { DIGEST_PATTERN, runCli, withoutSecrets } from './cli.mjs'
import { isMain } from './is-main.mjs'

/** Fail unless the certificate fingerprint and strict JAR verification agree. */
export function verifySignature(
  bundle,
  certificate,
  fingerprint,
  { keytool = 'keytool', jarsigner = 'jarsigner', run = execFileSync } = {}
) {
  const normalized = String(fingerprint).replaceAll(':', '').toLowerCase()
  if (!DIGEST_PATTERN.test(normalized)) throw new Error('Expected a SHA-256 certificate fingerprint')
  const der = new X509Certificate(readFileSync(certificate)).raw
  if (createHash('sha256').update(der).digest('hex') !== normalized) {
    throw new Error('Upload certificate does not match the pinned fingerprint')
  }

  const directory = mkdtempSync(join(tmpdir(), 'mobile-android-verify-'))
  try {
    const truststore = join(directory, 'trust.p12')
    const env = {
      ...withoutSecrets(process.env),
      MOBILE_VERIFY_TRUSTSTORE_PASSWORD: randomBytes(24).toString('base64url'),
      LC_ALL: 'C'
    }
    const password = ['-storepass:env', 'MOBILE_VERIFY_TRUSTSTORE_PASSWORD']
    const options = { env, stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 }
    run(
      keytool,
      ['-importcert', '-noprompt', '-alias', 'mobile-upload', '-file', String(certificate),
        '-keystore', truststore, '-storetype', 'PKCS12', ...password],
      options
    )
    const output = run(
      jarsigner,
      ['-J-Duser.language=en', '-J-Duser.country=US', '-verify', '-strict',
        '-keystore', truststore, ...password, String(bundle), 'mobile-upload'],
      options
    )
    // jarsigner can exit zero for a completely unsigned archive, even with -strict.
    if (!String(output).includes('jar verified.')) throw new Error('AAB is not verified as signed')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url)) {
  await runCli('App AAB signature verification', () => {
    const { values, positionals } = parseArgs({
      options: {
        certificate: { type: 'string' },
        sha256: { type: 'string' },
        keytool: { type: 'string' },
        jarsigner: { type: 'string' }
      },
      allowPositionals: true
    })
    if (positionals.length !== 1 || !values.certificate || !values.sha256) {
      throw new Error('Usage: <aab> --certificate <pem> --sha256 <fingerprint>')
    }
    verifySignature(positionals[0], values.certificate, values.sha256, values)
    console.log('App AAB signature and pinned upload certificate verified')
  })
}
