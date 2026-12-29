#!/usr/bin/env node
/** Run one Play release under a non-expiring, generation-checked GCS lock. */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DIGEST_PATTERN, EDIT_ID_PATTERN, isObject, matches, POSITIVE_PATTERN, RUN_ID_PATTERN, runCli, same, SHA_PATTERN,
  TOKEN_PATTERN
} from './cli.mjs'
import { createUrl, gcsGet, objectUrl } from './gcs.mjs'
import { isMain } from './is-main.mjs'
import { buckets, lockName } from './mobile-config.mjs'

function lockBucket(bucket) {
  if (![buckets.playLocks, buckets.iosLocks].includes(bucket)) throw new Error('Invalid App lock bucket')
  return bucket
}

export async function acquireLock(
  token,
  owner,
  { bucket = buckets.playLocks, lock = lockName('android'), fetchFn = globalThis.fetch } = {}
) {
  let response
  let result
  try {
    response = await fetchFn(createUrl(lock, lockBucket(bucket)), {
      method: 'POST',
      body: JSON.stringify(owner),
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    })
    if (response.ok) result = await response.json()
  } catch (error) {
    if (error.message === 'Invalid App lock bucket') throw error
    throw new Error('App store lock acquisition is uncertain; inspect the lock before retry')
  }
  if (response.status === 412) throw new Error('App store lock already exists; inspect its owner before retry')
  if (!response.ok) throw new Error(`App store lock acquisition failed (${response.status})`)
  if (result?.name !== lock || !matches(POSITIVE_PATTERN, result.generation)) {
    throw new Error('App store lock acquisition is uncertain; inspect the lock before retry')
  }
  return result.generation
}

export async function releaseLock(
  token,
  generation,
  { bucket = buckets.playLocks, lock = lockName('android'), fetchFn = globalThis.fetch } = {}
) {
  const query = new URLSearchParams({ ifGenerationMatch: generation })
  const url = `${objectUrl(lock, lockBucket(bucket))}?${query}`
  let response
  try {
    response = await fetchFn(url, {
      method: 'DELETE',
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}` }
    })
  } catch {
    throw new Error('App store lock release is uncertain; inspect ownership')
  }
  if (!response.ok) throw new Error(`App store lock release failed (${response.status}); inspect ownership`)
  if (response.status !== 204) throw new Error('Unexpected App store lock release response')
}

/** Accept only a fresh receipt backed by matching durable non-commit records. */
export async function verifiedReviewWait(receipt, owner, token, { get = gcsGet } = {}) {
  if (!matches(TOKEN_PATTERN, token)) return false
  let data
  try {
    data = JSON.parse(readFileSync(receipt, 'utf8'))
  } catch {
    return false
  }
  if (!isObject(data) || !same(Object.keys(data).sort(), ['artifactSha256', 'editId', 'marker', 'number'])) return false
  const { number, marker, artifactSha256: digest, editId } = data
  if (
    !matches(POSITIVE_PATTERN, number) ||
    !matches(new RegExp(`^android-commit-attempts/${number}/[1-9]\\d*$`), marker) ||
    !matches(DIGEST_PATTERN, digest) ||
    !matches(EDIT_ID_PATTERN, editId)
  ) {
    return false
  }
  const attempt = await get(`${marker}.json`, token)
  if (!isObject(attempt)) return false
  const { versionCodes: codes, ...identity } = attempt
  return (
    same(identity, {
      platform: 'android',
      environment: owner.environment,
      sourceSha: owner.sourceSha,
      runId: owner.runId,
      artifactSha256: digest,
      editId
    }) &&
    Array.isArray(codes) &&
    codes.length > 0 &&
    codes.every(code => Number.isInteger(code) && code > 0) &&
    same([...new Set(codes)].sort((a, b) => a - b), codes) &&
    codes.includes(Number(number)) &&
    Math.max(...codes) === Number(number) &&
    same(await get(`${marker}-not-committed.json`, token), { reason: 'CHANGES_ALREADY_IN_REVIEW' })
  )
}

/** Release after success or a durably verified non-commit review conflict. */
export async function lockedRun(
  command,
  token,
  owner,
  { acquire = acquireLock, release = releaseLock, run = spawnSync, verifyWait = verifiedReviewWait, env = process.env } = {}
) {
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every(arg => typeof arg === 'string' && arg) ||
    !matches(TOKEN_PATTERN, token) ||
    !isObject(owner) ||
    !same(Object.keys(owner).sort(), ['environment', 'runId', 'sourceSha']) ||
    !['dev', 'ua'].includes(owner.environment) ||
    !matches(SHA_PATTERN, owner.sourceSha) ||
    !matches(RUN_ID_PATTERN, owner.runId)
  ) {
    throw new Error('Invalid Play lock arguments')
  }
  const generation = await acquire(token, owner)
  const childEnv = { ...env, MOBILE_PLAY_LOCK_GENERATION: generation }
  delete childEnv.MOBILE_PLAY_LOCK_ACCESS_TOKEN
  const directory = mkdtempSync(join(tmpdir(), 'mobile-play-wait-'))
  try {
    const receipt = join(directory, 'receipt.json')
    childEnv.MOBILE_PLAY_WAIT_RECEIPT = receipt
    const result = run(command[0], command.slice(1), { env: childEnv, stdio: 'inherit' })
    if (result.error) throw new Error(`Play release could not start (${result.error.code}); lock retained`)
    if (result.status === 75 && (await verifyWait(receipt, owner, childEnv.MOBILE_GCS_ACCESS_TOKEN))) {
      await release(token, generation)
      return 75
    }
    if (result.status !== 0) {
      throw new Error(`Play release exited ${result.status ?? result.signal}; lock retained for reconciliation`)
    }
    await release(token, generation)
    return 0
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url)) {
  await runCli('App Play lock', async () => {
    const args = process.argv.slice(2)
    const command = args[0] === '--' ? args.slice(1) : args
    const status = await lockedRun(command, process.env.MOBILE_PLAY_LOCK_ACCESS_TOKEN, {
      environment: process.env.MOBILE_ENV,
      sourceSha: process.env.MOBILE_SOURCE_SHA,
      runId: process.env.MOBILE_RUN_ID
    })
    console.log(
      status === 75
        ? 'App Play lock released; retry after the current review completes'
        : 'App Play lock released after the child completed'
    )
    return status
  })
}
