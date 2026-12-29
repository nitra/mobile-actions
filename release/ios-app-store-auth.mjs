#!/usr/bin/env node
import { Buffer } from 'node:buffer'
import { createPrivateKey, sign } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { isMain } from './is-main.mjs'

const ISSUER_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const KEY_ID_PATTERN = /^[A-Z0-9]{10}$/
const VERSION_PATTERN = /^10[1-9]\d*$/
const BUILD_NUMBER_PATTERN = /^[1-9]\d*$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * Sign a short-lived App Store Connect team-key JWT.
 * @param {object} credentials Team API key credentials.
 * @param {number} [now] Current Unix timestamp.
 * @returns {string} Signed JWT.
 */
export function makeToken(credentials, now = Math.floor(Date.now() / 1000)) {
  const { issuer_id: issuer, key_id: keyId, private_key_p8: pem } = credentials ?? {}
  if (
    typeof issuer !== 'string' ||
    !ISSUER_PATTERN.test(issuer) ||
    typeof keyId !== 'string' ||
    !KEY_ID_PATTERN.test(keyId) ||
    typeof pem !== 'string' ||
    !pem.startsWith('-----BEGIN PRIVATE KEY-----\n')
  ) {
    throw new Error('Invalid App Store Connect credentials')
  }
  let key
  try {
    key = createPrivateKey(pem)
  } catch {
    throw new Error('Invalid App Store Connect private key')
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('App Store Connect private key must use P-256')
  }
  const input = `${encode({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${encode({ iss: issuer, iat: now, exp: now + 600, aud: 'appstoreconnect-v1' })}`
  const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' })
  return `${input}.${signature.toString('base64url')}`
}

/**
 * Read the Apple API credentials supplied to this CI step.
 * @param {object} env Process environment.
 * @returns {object} Team API key credentials.
 */
export function readCredentials(env) {
  const value = env.APP_STORE_CONNECT_API_JSON
  if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > 65536)
    throw new Error('Invalid secret payload')
  try {
    return JSON.parse(value)
  } catch {
    throw new Error('Invalid secret payload')
  }
}

/**
 * Validate and select the requested operation before reading credentials.
 * @param {string[]} args Operation arguments.
 * @returns {object} Script and input mode.
 */
function validateOperation(args) {
  const selected =
    args.length === 2 && ['dev', 'ua', 'assign-dev', 'processing'].includes(args[0]) && VERSION_PATTERN.test(args[1])
  const uploading =
    args.length === 3 &&
    ['upload-dev', 'upload-ua'].includes(args[0]) &&
    BUILD_NUMBER_PATTERN.test(args[1]) &&
    typeof args[2] === 'string' &&
    args[2].length > 0
  const notes = args.length === 2 && args[0] === 'notes-ua' && BUILD_NUMBER_PATTERN.test(args[1])
  const preparing =
    args.length === 3 && args[0] === 'prepare-ua' && BUILD_NUMBER_PATTERN.test(args[1]) && SHA256_PATTERN.test(args[2])
  const submitting =
    args.length === 3 && args[0] === 'submit-ua' && BUILD_NUMBER_PATTERN.test(args[1]) && SHA256_PATTERN.test(args[2])
  const recording =
    args.length === 3 &&
    ['record-dev', 'record-ua'].includes(args[0]) &&
    BUILD_NUMBER_PATTERN.test(args[1]) &&
    SHA256_PATTERN.test(args[2])
  if (args.length && !selected && !uploading && !submitting && !preparing && !notes && !recording)
    throw new Error('Expected a supported operation and build arguments')
  return { selected, uploading, submitting, preparing, notes, recording }
}

/**
 * Select the helper script for a validated operation.
 * @param {string[]} args Operation arguments.
 * @returns {object} Script and input mode.
 */
function selectOperation(args) {
  const { selected, uploading, submitting, preparing, notes, recording } = validateOperation(args)
  const assignment = selected && args[0] === 'assign-dev'
  let script = './ios-store-floor.mjs'
  let scriptArgs = []
  if (recording) {
    script = './record-ios-delivery.mjs'
    scriptArgs = ['--environment', args[0].slice('record-'.length), '--build-number', args[1], '--ipa-sha256', args[2]]
  } else if (notes) {
    script = './set-ios-release-notes.mjs'
    scriptArgs = ['--build-number', args[1]]
  } else if (preparing) {
    script = './prepare-ios-version.mjs'
    scriptArgs = ['--build-number', args[1], '--ipa-sha256', args[2]]
  } else if (submitting) {
    script = './submit-ios-review.mjs'
    scriptArgs = ['--build-number', args[1], '--ipa-sha256', args[2]]
  } else if (uploading) {
    script = './upload-ios-ipa.mjs'
    scriptArgs = [args[2], '--environment', args[0].slice('upload-'.length), '--build-number', args[1]]
  } else if (args[0] === 'processing') {
    script = './inspect-ios-processing.mjs'
    scriptArgs = ['--build-version', args[1]]
  } else if (assignment) {
    script = './assign-ios-testflight.mjs'
    scriptArgs = ['--build-version', args[1]]
  } else if (selected) {
    script = './inspect-ios-build.mjs'
    scriptArgs = ['--environment', args[0], '--build-version', args[1]]
  }
  return { script, scriptArgs, uploading }
}

/**
 * Run the selected App Store Connect operation.
 * @param {object} [env] Process environment.
 * @param {typeof spawnSync} [run] Child process runner.
 * @param {string[]} [args] Optional operation, build version or number, and IPA path.
 */
export function main(env = process.env, run = spawnSync, args = []) {
  const { script, scriptArgs, uploading } = selectOperation(args)
  const credentials = readCredentials(env)
  const token = makeToken(credentials)
  const childEnv = { ...env, MOBILE_ASC_TOKEN: token }
  delete childEnv.APP_STORE_CONNECT_API_JSON
  delete childEnv.MOBILE_RELEASE_ACCESS_TOKEN
  delete childEnv.INFISICAL_TOKEN
  delete childEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  delete childEnv.ACTIONS_ID_TOKEN_REQUEST_URL
  if (uploading) delete childEnv.MOBILE_ASC_TOKEN
  const result = run(process.execPath, [fileURLToPath(new globalThis.URL(script, import.meta.url)), ...scriptArgs], {
    env: childEnv,
    stdio: uploading ? ['pipe', 'inherit', 'inherit'] : 'inherit',
    ...(uploading ? { input: JSON.stringify(credentials) } : {})
  })
  if (result.error || result.status !== 0) throw new Error('App Store Connect operation failed')
}

if (isMain(import.meta.url)) {
  try {
    main(process.env, spawnSync, process.argv.slice(2))
  } catch (error) {
    globalThis.console.error(error.message)
    process.exitCode = 1
  }
}
