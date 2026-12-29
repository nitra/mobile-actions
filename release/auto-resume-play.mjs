#!/usr/bin/env node
/** Resume only durable, verified Play review conflicts without another upload. */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isObject, runCli, same } from './cli.mjs'
import { isMain } from './is-main.mjs'
import { scan as scanRetries } from './scan-play-retries.mjs'

const script = name => fileURLToPath(new URL(name, import.meta.url))

/** Use recorded source identity and reacquire the app lock for every retry. */
export async function resumePending(environment, { scan = scanRetries, run = spawnSync } = {}) {
  const result = await scan(environment.MOBILE_GCS_ACCESS_TOKEN)
  if (!isObject(result) || !same(Object.keys(result).sort(), ['pending', 'unresolved'])) {
    throw new Error('Invalid Play retry scan result')
  }
  if (result.unresolved.length > 0) throw new Error('Unresolved Play commit markers require reconciliation')
  for (const item of result.pending) {
    const env = { ...environment, MOBILE_ENV: item.environment, MOBILE_SOURCE_SHA: item.sourceSha, MOBILE_RUN_ID: item.runId }
    const args = [
      script('with-play-lock.mjs'), '--', process.execPath, script('resume-play-commit.mjs'),
      '--environment', item.environment, '--build-number', item.number, '--bundle-sha256', item.sha256
    ]
    const outcome = run(process.execPath, args, { env, stdio: 'pipe', maxBuffer: 16 * 1024 * 1024 })
    if (outcome.status === 75) console.log(`App Play ${item.number} still has changes in review`)
    else if (outcome.status === 0) console.log(`App Play ${item.number} commit resumed`)
    else throw new Error(`App Play ${item.number} resume failed; reconcile lock and store state`)
  }
}

if (isMain(import.meta.url)) await runCli('App Play automatic resume', () => resumePending(process.env).then(() => 0))
