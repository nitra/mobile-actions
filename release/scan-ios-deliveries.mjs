#!/usr/bin/env node
/** Find verified App iOS uploads that still need delivery. */
import { DIGEST_PATTERN, isObject, matches, RUN_ID_PATTERN, runCli, same, SHA_PATTERN, sortedJson } from './cli.mjs'
import { gcsGet } from './gcs.mjs'
import { isMain } from './is-main.mjs'
import { listObjects } from './scan-play-retries.mjs'

const NAME = /^ios-upload-attempts\/([1-9]\d*)\.json$/

/** Return uploads with matching reservation and explicit successful-upload receipt. */
export async function scan(token, { listing = listObjects, get = gcsGet } = {}) {
  const pending = []
  const unresolved = []
  const seen = new Set()
  for await (const name of listing(token, { prefix: 'ios-upload-attempts/' })) {
    const match = NAME.exec(name)
    if (!match || seen.has(name)) throw new Error('Invalid or duplicate iOS upload marker name')
    seen.add(name)
    const [, number] = match
    if (Number(number) > 2_100_000_000) throw new Error('iOS build number exceeds limit')
    const item = await get(name, token)
    const keys = ['artifactSha256', 'environment', 'platform', 'runId', 'sourceSha']
    if (!isObject(item) || !same(Object.keys(item).sort(), keys)) {
      unresolved.push(number)
      continue
    }
    const { platform, environment, sourceSha, runId, artifactSha256: digest } = item
    if (
      platform !== 'ios' ||
      !['dev', 'ua'].includes(environment) ||
      !matches(SHA_PATTERN, sourceSha) ||
      !matches(RUN_ID_PATTERN, runId) ||
      !matches(DIGEST_PATTERN, digest)
    ) {
      unresolved.push(number)
      continue
    }
    const owner = { platform: 'ios', environment, sourceSha, runId }
    const delivered = await get(`ios-delivery-complete/${number}.json`, token)
    if (
      !same(await get(`ios/${number}.json`, token), owner) ||
      !same(await get(`ios-upload-complete/${number}.json`, token), item) ||
      (delivered !== null && !same(delivered, item))
    ) {
      unresolved.push(number)
      continue
    }
    if (delivered === null) pending.push({ number, environment, sourceSha, runId, sha256: digest })
  }
  pending.sort((a, b) => Number(a.number) - Number(b.number))
  unresolved.sort((a, b) => Number(a) - Number(b))
  return { pending, unresolved }
}

if (isMain(import.meta.url)) {
  await runCli('App iOS delivery scan', async () => console.log(sortedJson(await scan(process.env.MOBILE_GCS_ACCESS_TOKEN))))
}
