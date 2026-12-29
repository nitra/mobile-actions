#!/usr/bin/env node
/** Commit a verified App Play edit without cancelling a release already in review. */
import { writeFileSync } from 'node:fs'
import { matchesDesired, trackReleases } from './assign-play-track.mjs'
import {
  cliArgs, DIGEST_PATTERN, EDIT_ID_PATTERN, matches, RUN_ID_PATTERN, runCli, same, SHA_PATTERN, sortedJson,
  TOKEN_PATTERN
} from './cli.mjs'
import { gcsCreate, gcsGet } from './gcs.mjs'
import { HttpError, requestJson } from './http.mjs'
import { getJson, ROOT, TRACKS, versionCode } from './inspect-play-edit.mjs'
import { isMain } from './is-main.mjs'
import { versionName } from './mobile-config.mjs'

export function playRequest(url, token, { data, method }) {
  return requestJson(url, token, {
    method,
    body: data,
    headers: data === undefined ? {} : { 'Content-Type': 'application/json' }
  })
}

/** Allow a new attempt only after all previous attempts have a known non-commit result. */
export async function claimCommit(
  { number, environment, sourceSha, runId, digest, editId, codes, gcsToken },
  { get = gcsGet, create = gcsCreate } = {}
) {
  const expected = { platform: 'android', environment, sourceSha, runId }
  if (!same(await get(`android/${number}.json`, gcsToken), expected)) {
    throw new Error('Android build reservation does not match this run')
  }
  if (!same(await get(`android-upload-attempts/${number}.json`, gcsToken), { ...expected, artifactSha256: digest })) {
    throw new Error('Android upload marker does not match this artifact')
  }
  const wanted = { ...expected, artifactSha256: digest, editId, versionCodes: codes }
  for (let sequence = 1; sequence <= 1000; sequence++) {
    const base = `android-commit-attempts/${number}/${sequence}`
    const attempt = await get(`${base}.json`, gcsToken)
    if (attempt === null) {
      await create(`${base}.json`, wanted, gcsToken)
      return base
    }
    if (!same(attempt, wanted)) throw new Error('Previous Play commit attempt has unexpected identity')
    if (!same(await get(`${base}-not-committed.json`, gcsToken), { reason: 'CHANGES_ALREADY_IN_REVIEW' })) {
      throw new Error('Previous Play commit outcome is unresolved; reconcile before retry')
    }
  }
  throw new Error('Too many Play commit attempts')
}

/** Validate the edit and report the Play error without printing credentials. */
export async function validateEdit(editId, token, { request = playRequest } = {}) {
  let result
  try {
    result = await request(`${ROOT}/${editId}:validate`, token, { data: '', method: 'POST' })
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    let message = ''
    try {
      const value = JSON.parse(error.body).error.message
      if (typeof value === 'string') message = value
    } catch {
      // The status alone is reported when Play sends no readable message.
    }
    message = message.replaceAll(token, '[redacted]').split(/\s+/).filter(Boolean).join(' ').slice(0, 500)
    throw new Error(`Play edit validation failed (HTTP ${error.status})${message ? `: ${message}` : ''}`)
  }
  if (result?.id !== editId) throw new Error('Play edit validation did not confirm the intended edit')
}

function isReviewConflict(error) {
  if (error.status !== 400) return false
  try {
    return JSON.parse(error.body).error.details.some(item => item?.reason === 'CHANGES_ALREADY_IN_REVIEW')
  } catch {
    return false
  }
}

/** Verify App edit and commit once; return retryable only for Google's explicit review conflict. */
export async function commit(
  { editId, environment, number, digest, codes, playToken, sourceSha, runId, gcsToken },
  { fetch = getJson, request = playRequest, claim = claimCommit, create = gcsCreate } = {}
) {
  if (
    !matches(EDIT_ID_PATTERN, editId) ||
    !Object.hasOwn(TRACKS, environment) ||
    typeof number !== 'string' ||
    !matches(DIGEST_PATTERN, digest) ||
    !matches(TOKEN_PATTERN, playToken) ||
    !matches(TOKEN_PATTERN, gcsToken) ||
    !matches(SHA_PATTERN, sourceSha) ||
    !matches(RUN_ID_PATTERN, runId)
  ) {
    throw new Error('Invalid Play commit arguments')
  }
  const code = versionCode(number)
  if (!Array.isArray(codes) || codes.length === 0) throw new Error('Expected retained version codes')
  const expected = codes.map(versionCode).sort((a, b) => a - b)
  if (new Set(expected).size !== expected.length || !expected.includes(code) || Math.max(...expected) !== code) {
    throw new Error('Invalid retained version codes')
  }
  const root = `${ROOT}/${editId}`
  if ((await fetch(root, playToken))?.id !== editId) throw new Error('Play edit identity mismatch')
  const bundles = await fetch(`${root}/bundles`, playToken)
  if (typeof bundles !== 'object' || bundles === null || !Array.isArray(bundles.bundles ?? []) || bundles.nextPageToken) {
    throw new Error('Invalid Play bundle list')
  }
  const found = (bundles.bundles ?? []).filter(item => item?.versionCode === code && item.sha256 === digest)
  if (found.length !== 1) throw new Error('Play edit does not contain the expected bundle')
  const track = TRACKS[environment]
  const releases = trackReleases(await fetch(`${root}/tracks/${track}`, playToken), track)
  if (!matchesDesired(releases, versionName(number), new Set(expected))) {
    throw new Error('Play track does not match the intended release')
  }
  await validateEdit(editId, playToken, { request })
  const marker = await claim({
    number, environment, sourceSha, runId, digest, editId, codes: expected, gcsToken
  })
  let result
  try {
    result = await request(`${root}:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW`, playToken, {
      data: '',
      method: 'POST'
    })
  } catch (error) {
    if (!(error instanceof HttpError)) throw new Error('Play commit outcome is uncertain; reconcile before retry')
    if (isReviewConflict(error)) {
      await create(`${marker}-not-committed.json`, { reason: 'CHANGES_ALREADY_IN_REVIEW' }, gcsToken)
      return { edit_id: editId, committed: false, retryable_after_review: true, retry_marker: marker }
    }
    throw new Error(`Play commit failed (${error.status}); reconcile before retry`)
  }
  if (result?.id !== editId) throw new Error('Play commit response is uncertain; reconcile before retry')
  // Persist confirmation for later scheduling; failure must not trigger another commit.
  await create(`${marker}-committed.json`, { editId }, gcsToken)
  return { edit_id: editId, committed: true, review_or_publication_verified: false }
}

/** Record only a durably confirmed review conflict for the lock wrapper. */
export function writeWaitReceipt(path, result, number, digest) {
  if (!path) return
  const receipt = { marker: result.retry_marker, editId: result.edit_id, number, artifactSha256: digest }
  writeFileSync(path, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 })
}

/** CLI body; returns 75 when the release must wait for the current review. */
export async function main(args = process.argv.slice(2), { env = process.env, run = commit, log = console.log } = {}) {
  const { values } = cliArgs(['edit-id', 'environment', 'build-number', 'bundle-sha256', 'version-codes'], 0, args)
  const result = await run({
    editId: values['edit-id'],
    environment: values.environment,
    number: values['build-number'],
    digest: values['bundle-sha256'],
    codes: values['version-codes'].split(','),
    playToken: env.MOBILE_PLAY_ACCESS_TOKEN,
    sourceSha: env.MOBILE_SOURCE_SHA,
    runId: env.MOBILE_RUN_ID,
    gcsToken: env.MOBILE_GCS_ACCESS_TOKEN
  })
  log(sortedJson(result))
  if (!result.retryable_after_review) return 0
  writeWaitReceipt(env.MOBILE_PLAY_WAIT_RECEIPT, result, values['build-number'], values['bundle-sha256'])
  return 75
}

if (isMain(import.meta.url)) await runCli('App Play commit', () => main())
