#!/usr/bin/env node
/** Serialize App iOS production mutations with a non-expiring GCS lock. */
import { spawnSync } from 'node:child_process'
import { isObject, matches, RUN_ID_PATTERN, runCli, same, SHA_PATTERN, TOKEN_PATTERN } from './cli.mjs'
import { isMain } from './is-main.mjs'
import { buckets, lockName } from './mobile-config.mjs'
import { acquireLock, releaseLock } from './with-play-lock.mjs'

const target = () => ({ bucket: buckets.iosLocks, lock: lockName('ios') })

export const acquireIosLock = (token, owner, options = {}) => acquireLock(token, owner, { ...target(), ...options })
export const releaseIosLock = (token, generation, options = {}) => releaseLock(token, generation, { ...target(), ...options })

/** Keep the lock after errors because a store mutation may already have happened. */
export async function lockedRun(
  command,
  token,
  owner,
  { acquire = acquireIosLock, release = releaseIosLock, run = spawnSync, env = process.env } = {}
) {
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every(arg => typeof arg === 'string' && arg) ||
    !matches(TOKEN_PATTERN, token) ||
    !isObject(owner) ||
    !same(Object.keys(owner).sort(), ['environment', 'runId', 'sourceSha']) ||
    owner.environment !== 'ua' ||
    !matches(SHA_PATTERN, owner.sourceSha) ||
    !matches(RUN_ID_PATTERN, owner.runId)
  ) {
    throw new Error('Invalid iOS production lock arguments')
  }
  const generation = await acquire(token, owner)
  const childEnv = { ...env, MOBILE_IOS_LOCK_GENERATION: generation }
  delete childEnv.MOBILE_IOS_LOCK_ACCESS_TOKEN
  const result = run(command[0], command.slice(1), { env: childEnv, stdio: 'inherit' })
  if (result.error || result.status !== 0) {
    throw new Error(`iOS release exited ${result.status ?? result.signal ?? result.error.code}; lock retained for reconciliation`)
  }
  await release(token, generation)
}

if (isMain(import.meta.url)) {
  await runCli('App iOS production lock', async () => {
    const args = process.argv.slice(2)
    await lockedRun(args[0] === '--' ? args.slice(1) : args, process.env.MOBILE_IOS_LOCK_ACCESS_TOKEN, {
      environment: process.env.MOBILE_ENV,
      sourceSha: process.env.MOBILE_SOURCE_SHA,
      runId: process.env.MOBILE_RUN_ID
    })
    console.log('App iOS production lock released after successful child completion')
  })
}
