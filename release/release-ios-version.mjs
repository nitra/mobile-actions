#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import process from 'node:process'
import { main as appleOperation } from './ios-app-store-auth.mjs'

const NUMBER_PATTERN = /^[1-9]\d*$/
const SHA_PATTERN = /^[0-9a-f]{64}$/

/**
 * Check the durable delivery receipt without passing OIDC credentials to Python.
 * @param {object} env Release environment.
 * @returns {boolean} Whether the exact delivery is already complete.
 */
function alreadyDelivered(env) {
  const childEnv = { ...env }
  delete childEnv.INFISICAL_TOKEN
  delete childEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  delete childEnv.ACTIONS_ID_TOKEN_REQUEST_URL
  const result = spawnSync('python3', [fileURLToPath(new globalThis.URL('./check-ios-delivery.py', import.meta.url))], {
    env: childEnv,
    encoding: 'utf8'
  })
  if (result.error || result.status !== 0) throw new Error('Could not verify iOS delivery receipt')
  const data = JSON.parse(result.stdout)
  if (typeof data?.complete !== 'boolean') throw new Error('Invalid iOS delivery receipt response')
  return data.complete
}

/**
 * Prepare and submit one verified build while the parent holds the iOS lock.
 * @param {object} env Release environment.
 * @param {typeof spawnSync} [run] Child process runner for App Store Connect operations.
 * @param {typeof alreadyDelivered} checkReceipt Durable receipt checker.
 * @returns {void}
 */
export function release(env, run, checkReceipt = alreadyDelivered) {
  const { CI_BUILD_NUMBER: number, MOBILE_IPA_SHA256: digest, MOBILE_IOS_LOCK_GENERATION: generation } = env
  if (
    env.MOBILE_MOBILE_ENV !== 'ua' ||
    !NUMBER_PATTERN.test(number || '') ||
    !SHA_PATTERN.test(digest || '') ||
    !NUMBER_PATTERN.test(generation || '')
  )
    throw new Error('Invalid iOS production release inputs or missing lock')
  if (checkReceipt(env)) return
  for (const args of [
    ['prepare-ua', number, digest],
    ['notes-ua', number],
    ['submit-ua', number, digest],
    ['record-ua', number, digest]
  ]) {
    appleOperation(env, run, args)
  }
  if (!checkReceipt(env)) throw new Error('Missing iOS delivery receipt after submission')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    release(process.env)
  } catch (error) {
    globalThis.console.error(error.message)
    process.exitCode = 1
  }
}
