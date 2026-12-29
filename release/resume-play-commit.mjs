#!/usr/bin/env node
/** Resume a known-not-committed App Play edit under the existing app lock. */
import { matchesDesired, releaseCodes, trackReleases } from './assign-play-track.mjs'
import {
  cliArgs, DIGEST_PATTERN, EDIT_ID_PATTERN, isObject, matches, POSITIVE_PATTERN, RUN_ID_PATTERN, runCli, same,
  SHA_PATTERN, sortedJson, TOKEN_PATTERN
} from './cli.mjs'
import { commit as commitEdit, writeWaitReceipt } from './commit-play-edit.mjs'
import { gcsGet } from './gcs.mjs'
import { HttpError, requestJson } from './http.mjs'
import { getJson, ROOT, TRACKS, versionCode } from './inspect-play-edit.mjs'
import { isMain } from './is-main.mjs'
import { versionName } from './mobile-config.mjs'

export async function latestSafeAttempt(
  { number, environment, sourceSha, runId, digest, token },
  { get = gcsGet } = {}
) {
  const expected = { platform: 'android', environment, sourceSha, runId }
  if (!same(await get(`android/${number}.json`, token), expected)) {
    throw new Error('Android build reservation does not match this run')
  }
  const identity = { ...expected, artifactSha256: digest }
  if (!same(await get(`android-upload-attempts/${number}.json`, token), identity)) {
    throw new Error('Android upload marker does not match this artifact')
  }
  let last = null
  for (let sequence = 1; sequence <= 1000; sequence++) {
    const base = `android-commit-attempts/${number}/${sequence}`
    const attempt = await get(`${base}.json`, token)
    if (attempt === null) {
      if (last === null) throw new Error('No verified Play review conflict exists')
      return last
    }
    const { editId, versionCodes: codes, ...rest } = isObject(attempt) ? attempt : {}
    if (
      !same(rest, identity) ||
      !matches(EDIT_ID_PATTERN, editId) ||
      !Array.isArray(codes) ||
      codes.length === 0 ||
      codes.some(code => !Number.isInteger(code) || code < 1) ||
      !same([...new Set(codes)].sort((a, b) => a - b), codes) ||
      (last !== null && !same(attempt, last))
    ) {
      throw new Error('Previous Play commit attempt has unexpected identity')
    }
    if (!same(await get(`${base}-not-committed.json`, token), { reason: 'CHANGES_ALREADY_IN_REVIEW' })) {
      throw new Error('Previous Play commit outcome is unresolved; reconcile before retry')
    }
    last = attempt
  }
  throw new Error('Too many Play commit attempts')
}

async function readEdit(editId, token) {
  let result
  try {
    result = await requestJson(`${ROOT}/${editId}`, token)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    if (error.status === 404) return null
    throw new Error(`Play edit lookup failed (${error.status})`)
  }
  if (result?.id !== editId) throw new Error('Play edit identity is uncertain')
  return result
}

/** Retry only after a proven review conflict; never repeat an uncertain commit or upload. */
export async function resume(
  { number, environment, digest, playToken, sourceSha, runId, gcsToken, lockGeneration },
  { lastAttempt = latestSafeAttempt, getEdit = readEdit, fetch = getJson, commit = commitEdit } = {}
) {
  if (
    typeof number !== 'string' ||
    !Object.hasOwn(TRACKS, environment) ||
    !matches(DIGEST_PATTERN, digest) ||
    !matches(POSITIVE_PATTERN, lockGeneration) ||
    !matches(TOKEN_PATTERN, playToken) ||
    !matches(TOKEN_PATTERN, gcsToken) ||
    !matches(SHA_PATTERN, sourceSha) ||
    !matches(RUN_ID_PATTERN, runId)
  ) {
    throw new Error('Invalid Play resume inputs or missing lock')
  }
  const code = versionCode(number)
  const attempt = await lastAttempt({ number, environment, sourceSha, runId, digest, token: gcsToken })
  const { editId } = attempt
  if ((await getEdit(editId, playToken)) === null) {
    // Another actor may have invalidated or committed the edit after the
    // recorded conflict. Do not infer publication or reuse the build number.
    throw new Error('Play edit is unavailable; reconcile store state before building or retrying')
  }
  const track = TRACKS[environment]
  const releases = trackReleases(await fetch(`${ROOT}/${editId}/tracks/${track}`, playToken), track)
  if (releases.length !== 1) throw new Error('Play track changed; reconcile before retry')
  const codes = releaseCodes(releases[0])
  if (
    !codes.includes(code) ||
    Math.max(...codes) !== code ||
    !same(new Set(codes), new Set(attempt.versionCodes)) ||
    !matchesDesired(releases, versionName(number), new Set(attempt.versionCodes))
  ) {
    throw new Error('Play track changed; reconcile before retry')
  }
  const outcome = await commit({
    editId, environment, number, digest, codes: codes.map(String), playToken, sourceSha, runId, gcsToken
  })
  return { status: 'commit_attempted', edit_id: editId, requires_new_build: false, commit: outcome }
}

if (isMain(import.meta.url)) {
  await runCli('App Play resume', async () => {
    const { values } = cliArgs(['build-number', 'environment', 'bundle-sha256'])
    const env = process.env
    const result = await resume({
      number: values['build-number'],
      environment: values.environment,
      digest: values['bundle-sha256'],
      playToken: env.MOBILE_PLAY_ACCESS_TOKEN,
      sourceSha: env.MOBILE_SOURCE_SHA,
      runId: env.MOBILE_RUN_ID,
      gcsToken: env.MOBILE_GCS_ACCESS_TOKEN,
      lockGeneration: env.MOBILE_PLAY_LOCK_GENERATION
    })
    console.log(sortedJson(result))
    if (!result.commit.retryable_after_review) return 0
    writeWaitReceipt(env.MOBILE_PLAY_WAIT_RECEIPT, result.commit, values['build-number'], values['bundle-sha256'])
    return 75
  })
}
