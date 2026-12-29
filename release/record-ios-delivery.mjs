#!/usr/bin/env node
/** Record verified App TestFlight availability or App Store submission. */
import { cliArgs, DIGEST_PATTERN, matches, POSITIVE_PATTERN, RUN_ID_PATTERN, runCli, same, SHA_PATTERN, sortedJson, TOKEN_PATTERN } from './cli.mjs'
import { gcsCreate, gcsGet } from './gcs.mjs'
import { inspectBuild } from './inspect-ios-build.mjs'
import { isMain } from './is-main.mjs'
import { requireIosLock } from './submit-ios-review.mjs'

/** Check upload provenance and whether this exact delivery has a receipt. */
export async function receipt({ number, environment, digest, sourceSha, runId, gcsToken }, { get = gcsGet } = {}) {
  if (
    !matches(POSITIVE_PATTERN, number) ||
    !['dev', 'ua'].includes(environment) ||
    !matches(DIGEST_PATTERN, digest) ||
    !matches(SHA_PATTERN, sourceSha) ||
    !matches(RUN_ID_PATTERN, runId) ||
    !matches(TOKEN_PATTERN, gcsToken)
  ) {
    throw new Error('Invalid iOS delivery receipt inputs')
  }
  const owner = { platform: 'ios', environment, sourceSha, runId }
  const expected = { ...owner, artifactSha256: digest }
  if (
    !same(await get(`ios/${number}.json`, gcsToken), owner) ||
    !same(await get(`ios-upload-attempts/${number}.json`, gcsToken), expected) ||
    !same(await get(`ios-upload-complete/${number}.json`, gcsToken), expected)
  ) {
    throw new Error('iOS upload provenance does not match the delivery')
  }
  const existing = await get(`ios-delivery-complete/${number}.json`, gcsToken)
  if (existing === null) return false
  if (!same(existing, expected)) throw new Error('iOS delivery receipt has an unexpected identity')
  return true
}

/** Verify exact upload provenance and current store state before the durable receipt. */
export async function record(input, { get = gcsGet, create = gcsCreate, inspect = inspectBuild } = {}) {
  const { number, environment, digest, sourceSha, runId, token, gcsToken } = input
  if (!matches(TOKEN_PATTERN, token)) throw new Error('Missing App Store Connect token')
  if (await receipt(input, { get })) return { already_recorded: true }
  const expected = { platform: 'ios', environment, sourceSha, runId, artifactSha256: digest }
  const state = await inspect(`10${number}`, environment, token)
  if (environment === 'dev') {
    if (state.available_to_group !== true) throw new Error('internal TestFlight group availability is not confirmed')
  } else {
    const version = state.app_store_version
    const marker = await get(`ios-review-attempts/${number}.json`, gcsToken)
    if (
      version?.releaseType !== 'AFTER_APPROVAL' ||
      !['WAITING_FOR_REVIEW', 'IN_REVIEW', 'READY_FOR_DISTRIBUTION'].includes(version.appVersionState) ||
      !same(marker, { ...expected, appId: state.app_id, versionId: version.id, buildId: state.build_id })
    ) {
      throw new Error('App App Store submission or provenance is not confirmed')
    }
  }
  await create(`ios-delivery-complete/${number}.json`, expected, gcsToken)
  return { already_recorded: false }
}

if (isMain(import.meta.url)) {
  await runCli('App iOS delivery receipt', async () => {
    const { values } = cliArgs(['build-number', 'environment', 'ipa-sha256'])
    const env = process.env
    if (values.environment === 'ua') requireIosLock(env)
    const result = await record({
      number: values['build-number'],
      environment: values.environment,
      digest: values['ipa-sha256'],
      sourceSha: env.MOBILE_SOURCE_SHA,
      runId: env.MOBILE_RUN_ID,
      token: env.MOBILE_ASC_TOKEN,
      gcsToken: env.MOBILE_GCS_ACCESS_TOKEN
    })
    console.log(sortedJson(result))
  })
}
