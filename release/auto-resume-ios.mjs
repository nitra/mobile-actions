#!/usr/bin/env node
/** Resume confirmed iOS uploads without uploading an IPA again. */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isObject, runCli, same } from './cli.mjs'
import { isMain } from './is-main.mjs'
import { scan as scanDeliveries } from './scan-ios-deliveries.mjs'

const script = name => fileURLToPath(new URL(name, import.meta.url))

export async function resumePending(environment, { scan = scanDeliveries, run = spawnSync } = {}) {
  const result = await scan(environment.MOBILE_GCS_ACCESS_TOKEN)
  if (!isObject(result) || !same(Object.keys(result).sort(), ['pending', 'unresolved'])) {
    throw new Error('Invalid iOS delivery scan result')
  }
  if (result.unresolved.length > 0) throw new Error('Unresolved iOS upload markers require reconciliation')
  for (const item of result.pending) {
    const env = {
      ...environment,
      MOBILE_ENV: item.environment,
      MOBILE_SOURCE_SHA: item.sourceSha,
      MOBILE_RUN_ID: item.runId,
      CI_BUILD_NUMBER: item.number,
      MOBILE_IPA_SHA256: item.sha256
    }
    const call = (args, { parse = false } = {}) => {
      const outcome = run(process.execPath, args, { env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
      if (outcome.status !== 0) throw new Error(`App iOS ${item.number} recovery failed; inspect store state and lock`)
      return parse ? JSON.parse(outcome.stdout) : null
    }
    const auth = script('ios-app-store-auth.mjs')
    let state = call([auth, 'processing', `10${item.number}`], { parse: true })
    if (state.status === 'WAITING') continue
    if (state.status !== 'READY') {
      throw new Error(`App iOS ${item.number} failed Apple processing or returned an invalid state`)
    }
    if (item.environment === 'ua') {
      call([script('with-ios-lock.mjs'), '--', process.execPath, script('release-ios-version.mjs')])
    } else {
      call([auth, 'assign-dev', `10${item.number}`])
      state = call([auth, 'dev', `10${item.number}`], { parse: true })
      if (state.available_to_group !== true) continue
      call([auth, 'record-dev', item.number, item.sha256])
    }
    console.log(`App iOS ${item.number} delivery confirmed`)
  }
}

if (isMain(import.meta.url)) await runCli('App iOS automatic resume', () => resumePending(process.env).then(() => 0))
