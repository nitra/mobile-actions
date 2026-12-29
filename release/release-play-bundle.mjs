#!/usr/bin/env node
/** Release one signed App AAB through a single Google Play edit under the app lock. */
import { existsSync, statSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { assign as assignTrack } from './assign-play-track.mjs'
import { EDIT_ID_PATTERN, matches, POSITIVE_PATTERN, RUN_ID_PATTERN, runCli, SHA_PATTERN, sortedJson, TOKEN_PATTERN } from './cli.mjs'
import { commit as commitEdit, writeWaitReceipt } from './commit-play-edit.mjs'
import { gcsCreate } from './gcs.mjs'
import { HttpError, requestJson } from './http.mjs'
import { inspectEdit, ROOT, versionCode } from './inspect-play-edit.mjs'
import { isMain } from './is-main.mjs'
import { upload as uploadBundle } from './upload-android-bundle.mjs'
import { verifyAab } from './verify-android-aab.mjs'
import { verifySignature } from './verify-android-signature.mjs'

const FINGERPRINT_PATTERN = /^(?:[0-9a-fA-F]{2}:?){31}[0-9a-fA-F]{2}$/

export async function createEdit(token) {
  let result
  try {
    result = await requestJson(ROOT, token, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })
  } catch (error) {
    if (error instanceof HttpError) throw new Error(`Could not create Play edit (${error.status})`)
    throw error
  }
  if (!matches(EDIT_ID_PATTERN, result?.id)) throw new Error('Play edit creation outcome is uncertain')
  return result.id
}

/** Run ordered release steps; caller must hold the Play app lock throughout. */
export async function release(
  input,
  {
    verifyMetadata = verifyAab, verifyCertificate = verifySignature, create = createEdit, inspect = inspectEdit,
    upload = uploadBundle, record = gcsCreate, assign = assignTrack, commit = commitEdit
  } = {}
) {
  const {
    aab, number, environment, tool, cert, fingerprint, playToken, sourceSha, runId, gcsToken, tempRoot, lockGeneration
  } = input
  if (
    !['dev', 'ua'].includes(environment) ||
    typeof number !== 'string' ||
    !matches(POSITIVE_PATTERN, lockGeneration) ||
    !matches(TOKEN_PATTERN, playToken) ||
    !matches(TOKEN_PATTERN, gcsToken) ||
    !matches(SHA_PATTERN, sourceSha) ||
    !matches(RUN_ID_PATTERN, runId) ||
    !matches(FINGERPRINT_PATTERN, fingerprint) ||
    !tempRoot ||
    !existsSync(tempRoot) ||
    ![aab, tool, cert].every(path => path && statSync(path, { throwIfNoEntry: false })?.isFile())
  ) {
    throw new Error('Invalid App Play release inputs or missing lock')
  }
  const code = versionCode(number)
  // Validate before creating an edit, then upload verifies its isolated copy again.
  await verifyMetadata(aab, environment, number, tool)
  await verifyCertificate(aab, cert, fingerprint)
  const editId = await create(playToken)
  const observed = (await inspect(editId, playToken))?.current_version_codes
  if (!Array.isArray(observed) || observed.some(value => !Number.isInteger(value))) {
    throw new Error('Play edit inspection returned invalid version codes')
  }
  if (observed.some(value => value >= code)) {
    throw new Error('Reserved version code is not newer than the current edit; reconcile and reserve another')
  }
  const bundle = await upload({
    aab, number, environment, tool, cert, fingerprint, editId, playToken, sourceSha, runId, gcsToken, tempRoot
  })
  await record(
    `android-upload-complete/${code}.json`,
    { platform: 'android', environment, sourceSha, runId, artifactSha256: bundle.sha256, editId },
    gcsToken
  )
  const track = await assign(editId, environment, number, bundle.sha256, playToken)
  const result = await commit({
    editId, environment, number, digest: bundle.sha256, codes: track.version_codes.map(String), playToken, sourceSha,
    runId, gcsToken
  })
  return { edit_id: editId, version_code: code, sha256: bundle.sha256, track: track.track, commit: result }
}

if (isMain(import.meta.url)) {
  await runCli('App Play release', async () => {
    const names = ['build-number', 'environment', 'bundletool', 'certificate', 'certificate-sha256']
    const { values, positionals } = parseArgs({
      options: Object.fromEntries(names.map(name => [name, { type: 'string' }])),
      allowPositionals: true
    })
    if (positionals.length !== 1 || names.some(name => !values[name])) {
      throw new Error(`Usage: <aab> ${names.map(name => `--${name} <value>`).join(' ')}`)
    }
    const env = process.env
    const result = await release({
      aab: positionals[0],
      number: values['build-number'],
      environment: values.environment,
      tool: values.bundletool,
      cert: values.certificate,
      fingerprint: values['certificate-sha256'],
      playToken: env.MOBILE_PLAY_ACCESS_TOKEN,
      sourceSha: env.MOBILE_SOURCE_SHA,
      runId: env.MOBILE_RUN_ID,
      gcsToken: env.MOBILE_GCS_ACCESS_TOKEN,
      tempRoot: env.RUNNER_TEMP,
      lockGeneration: env.MOBILE_PLAY_LOCK_GENERATION
    })
    console.log(sortedJson(result))
    if (!result.commit.retryable_after_review) return 0
    writeWaitReceipt(env.MOBILE_PLAY_WAIT_RECEIPT, result.commit, values['build-number'], result.sha256)
    return 75
  })
}
