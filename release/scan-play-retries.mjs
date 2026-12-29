#!/usr/bin/env node
/** Find durable App Play review conflicts eligible for a safe resume. */
import { DIGEST_PATTERN, isObject, matches, RUN_ID_PATTERN, runCli, same, SHA_PATTERN, sortedJson, TOKEN_PATTERN } from './cli.mjs'
import { API, BUCKET, gcsGet } from './gcs.mjs'
import { requestJson } from './http.mjs'
import { versionCode } from './inspect-play-edit.mjs'
import { isMain } from './is-main.mjs'
import { recordName } from './mobile-config.mjs'
import { latestSafeAttempt } from './resume-play-commit.mjs'

const NAME = /^android-commit-attempts\/([1-9]\d*)\/([1-9]\d*)(-not-committed|-committed)?\.json$/

/** List every commit marker; reject malformed pages or pagination loops. */
export async function* listObjects(token, { prefix = 'android-commit-attempts/', fetchFn = globalThis.fetch } = {}) {
  if (!matches(TOKEN_PATTERN, token)) throw new Error('Missing GCS access token')
  if (!['android-commit-attempts/', 'ios-upload-attempts/'].includes(prefix)) throw new Error('Invalid App marker prefix')
  const physical = recordName(`${prefix}placeholder`).slice(0, -'placeholder'.length)
  const seen = new Set()
  let page
  for (let count = 0; count < 10_000; count++) {
    const query = new URLSearchParams({ prefix: physical, fields: 'items(name),nextPageToken' })
    if (page) query.set('pageToken', page)
    const result = await requestJson(`${API}/storage/v1/b/${BUCKET}/o?${query}`, token, { fetchFn })
    if (!isObject(result) || !Array.isArray(result.items ?? [])) throw new Error('Invalid GCS marker listing')
    for (const item of result.items ?? []) {
      if (typeof item?.name !== 'string') throw new Error('Invalid GCS marker entry')
      if (!item.name.startsWith(physical)) throw new Error('GCS marker outside requested prefix')
      yield prefix + item.name.slice(physical.length)
    }
    page = result.nextPageToken
    if (page === undefined || page === null) return
    if (typeof page !== 'string' || !page || page.length > 4096 || seen.has(page)) {
      throw new Error('Invalid GCS pagination token')
    }
    seen.add(page)
  }
  throw new Error('Too many GCS marker pages')
}

/** Return only conflicts whose full reservation and prior attempts are consistent. */
export async function scan(token, { listing = listObjects, get = gcsGet, verify = latestSafeAttempt } = {}) {
  const groups = new Map()
  for await (const name of listing(token)) {
    const match = NAME.exec(name)
    if (!match) throw new Error('Unexpected Play commit marker name')
    const [, number, sequence, kind] = match
    versionCode(number)
    if (Number(sequence) > 1000) throw new Error('Play commit attempt count exceeds limit')
    if (!groups.has(number)) groups.set(number, new Map())
    const attempts = groups.get(number)
    if (!attempts.has(Number(sequence))) attempts.set(Number(sequence), new Set())
    attempts.get(Number(sequence)).add(kind ?? 'attempt')
  }
  const pending = []
  const unresolved = []
  for (const [number, attempts] of [...groups].sort(([a], [b]) => Number(a) - Number(b))) {
    const sequence = Math.max(...attempts.keys())
    const kinds = attempts.get(sequence)
    // Sequences start at 1 and are unique, so a full run has exactly `sequence` entries.
    if (attempts.size !== sequence || !kinds.has('attempt') || kinds.size > 2) {
      unresolved.push(number)
      continue
    }
    const base = `android-commit-attempts/${number}/${sequence}`
    const item = await get(`${base}.json`, token)
    if (!isObject(item)) {
      unresolved.push(number)
      continue
    }
    if (kinds.has('-committed')) {
      if (!same(await get(`${base}-committed.json`, token), { editId: item.editId })) unresolved.push(number)
      continue
    }
    const { environment, sourceSha, runId, artifactSha256: digest } = item
    if (
      !kinds.has('-not-committed') ||
      !['dev', 'ua'].includes(environment) ||
      !matches(SHA_PATTERN, sourceSha) ||
      !matches(RUN_ID_PATTERN, runId) ||
      !matches(DIGEST_PATTERN, digest)
    ) {
      unresolved.push(number)
      continue
    }
    try {
      await verify({ number, environment, sourceSha, runId, digest, token }, { get })
    } catch {
      unresolved.push(number)
      continue
    }
    pending.push({ number, environment, sourceSha, runId, sha256: digest })
  }
  return { pending, unresolved }
}

if (isMain(import.meta.url)) {
  await runCli('App Play retry scan', async () => {
    console.log(sortedJson(await scan(process.env.MOBILE_GCS_ACCESS_TOKEN)))
  })
}
