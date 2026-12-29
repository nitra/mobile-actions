#!/usr/bin/env node
/** Upload a verified App IPA once per reserved build number with Apple altool. */
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { DIGEST_PATTERN, isObject, matches, POSITIVE_PATTERN, RUN_ID_PATTERN, runCli, same, SHA_PATTERN, TOKEN_PATTERN, withoutSecrets } from './cli.mjs'
import { exec } from './exec.mjs'
import { claimUpload, createUrl, reservationRequest } from './gcs.mjs'
import { isMain } from './is-main.mjs'
import { recordName } from './mobile-config.mjs'
import { verifyIpa } from './verify-ios-ipa.mjs'
import { verifyIosSignature } from './verify-ios-signature.mjs'

/** Record altool success once; this does not establish Apple processing success. */
export async function recordUpload({ number, environment, sourceSha, runId, digest, token }, { request = reservationRequest } = {}) {
  if (
    !matches(POSITIVE_PATTERN, number) ||
    Number(number) > 2_100_000_000 ||
    !['dev', 'ua'].includes(environment) ||
    !matches(SHA_PATTERN, sourceSha) ||
    !matches(RUN_ID_PATTERN, runId) ||
    !matches(DIGEST_PATTERN, digest) ||
    !matches(TOKEN_PATTERN, token)
  ) {
    throw new Error('Invalid upload completion marker inputs')
  }
  const name = recordName(`ios-upload-complete/${number}.json`)
  const value = { platform: 'ios', environment, sourceSha, runId, artifactSha256: digest }
  const result = await request(createUrl(name), token, { body: JSON.stringify(value) })
  if (result?.name !== name || !result.generation) {
    throw new Error('Upload completion marker is uncertain; reconcile with Apple before retry')
  }
}

async function fileDigest(path) {
  const hash = createHash('sha256')
  for await (const block of createReadStream(path)) hash.update(block)
  return hash.digest('hex')
}

/** Validate an isolated copy, consume its attempt and invoke Apple altool. */
export async function uploadIpa(
  { ipa, number, environment, certSha, sourceSha, runId, token, credentials, tempRoot },
  { verifyMetadata = verifyIpa, verifySignature = verifyIosSignature, claim = claimUpload, complete = recordUpload, run = exec } = {}
) {
  if (!isObject(credentials) || !same(Object.keys(credentials).sort(), ['issuer_id', 'key_id', 'private_key_p8'])) {
    throw new Error('Invalid Apple API key fields')
  }
  const { issuer_id: issuer, key_id: keyId, private_key_p8: pem } = credentials
  if (
    !matches(/^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$/, issuer) ||
    !matches(/^[A-Z0-9]{10}$/, keyId) ||
    typeof pem !== 'string' ||
    !pem.startsWith('-----BEGIN PRIVATE KEY-----\n')
  ) {
    throw new Error('Invalid Apple API key')
  }
  if (!tempRoot || !existsSync(tempRoot)) throw new Error('RUNNER_TEMP must be an existing directory')
  const source = statSync(ipa, { throwIfNoEntry: false })
  if (!source?.isFile() || source.size > 2 * 1024 * 1024 * 1024) throw new Error('Invalid IPA file')
  const root = mkdtempSync(join(tempRoot, 'mobile-ios-upload-'))
  try {
    const asset = join(root, 'App.ipa')
    copyFileSync(ipa, asset)
    chmodSync(asset, 0o600)
    const digest = await fileDigest(asset)
    await verifyMetadata(asset, environment, number)
    await verifySignature(asset, certSha)
    const keys = join(root, 'private_keys')
    mkdirSync(keys, { mode: 0o700 })
    writeFileSync(join(keys, `AuthKey_${keyId}.p8`), pem, { flag: 'wx', mode: 0o600 })
    const env = {
      ...withoutSecrets(process.env, ['MOBILE_GCS_ACCESS_TOKEN', 'MOBILE_RELEASE_ACCESS_TOKEN', 'MOBILE_ASC_TOKEN']),
      API_PRIVATE_KEYS_DIR: keys
    }
    const altool = args => run('xcrun', ['altool', ...args, '--api-key', keyId, '--api-issuer', issuer], { cwd: root, env, timeout: 1_800_000 })
    try {
      await altool(['--validate-app', asset])
    } catch {
      throw new Error('Apple IPA validation did not complete successfully')
    }
    const identity = { number, environment, sourceSha, runId, digest, token }
    await claim({ ...identity, platform: 'ios' })
    try {
      await altool(['--upload-app', '-f', asset])
    } catch {
      throw new Error('Apple upload result may be uncertain; inspect Apple before using a new build')
    }
    await complete(identity)
    return digest
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url)) {
  await runCli('App IPA upload', async () => {
    const { values, positionals } = parseArgs({
      options: { 'build-number': { type: 'string' }, environment: { type: 'string' } },
      allowPositionals: true
    })
    if (positionals.length !== 1 || !values['build-number'] || !['dev', 'ua'].includes(values.environment)) {
      throw new Error('Usage: <ipa> --build-number <n> --environment <dev|ua>')
    }
    const env = process.env
    let credentials
    try {
      credentials = JSON.parse(readFileSync(0, 'utf8'))
    } catch {
      // A parse error message would echo part of the key.
      throw new Error('Invalid Apple API key input')
    }
    const digest = await uploadIpa({
      ipa: positionals[0],
      number: values['build-number'],
      environment: values.environment,
      certSha: env.MOBILE_IOS_CERT_SHA256,
      sourceSha: env.MOBILE_SOURCE_SHA,
      runId: env.MOBILE_RUN_ID,
      token: env.MOBILE_GCS_ACCESS_TOKEN,
      credentials,
      tempRoot: env.RUNNER_TEMP
    })
    console.log(`Apple upload tool returned exit code 0 for IPA SHA-256 ${digest}; verify receipt and processing in App Store Connect`)
  })
}
