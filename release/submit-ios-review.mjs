#!/usr/bin/env node
/** Submit an already prepared App iOS version in its own review submission. */
import { cliArgs, DIGEST_PATTERN, matches, POSITIVE_PATTERN, RUN_ID_PATTERN, runCli, same, SHA_PATTERN, sortedJson, TOKEN_PATTERN } from './cli.mjs'
import { gcsCreate, gcsGet } from './gcs.mjs'
import { HttpError, requestJson } from './http.mjs'
import { resourceId } from './inspect-ios-build.mjs'
import { isMain } from './is-main.mjs'
import { API, findAppId, getJson, numberFromBuild, pages } from './ios-store-floor.mjs'
import { config, versionName } from './mobile-config.mjs'

const NOTES = config.releaseNotes

/** Preserve explicitly approved localization text on a one-time migrated draft. */
export function releaseNotesMatch(versionId, localizations) {
  const migration = config.apple?.draftMigration
  if (migration?.id !== versionId) return [...localizations.values()].every(item => item.whatsNew === NOTES)
  const expected = migration.releaseNotes
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return false
  const values = [...localizations.values()]
  return values.length === Object.keys(expected).length && values.every(item =>
    Object.hasOwn(expected, item.locale) && typeof expected[item.locale] === 'string' && item.whatsNew === expected[item.locale]
  )
}

/** Use only a caller-constructed Apple API path without redirects. */
export async function mutate(path, token, body, method) {
  try {
    return await requestJson(API + path, token, {
      method,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' }
    })
  } catch (error) {
    if (error instanceof HttpError) {
      throw new Error(`App Store Connect request failed (${error.status}); reconcile before retry`)
    }
    throw error
  }
}

export async function claimReview(
  { number, sourceSha, runId, digest, appId, versionId, buildId, token },
  { get = gcsGet, create = gcsCreate } = {}
) {
  const expected = { platform: 'ios', environment: 'ua', sourceSha, runId }
  if (!same(await get(`ios/${number}.json`, token), expected)) throw new Error('iOS build reservation does not match this run')
  if (!same(await get(`ios-upload-attempts/${number}.json`, token), { ...expected, artifactSha256: digest })) {
    throw new Error('iOS upload marker does not match this artifact')
  }
  await create(`ios-review-attempts/${number}.json`, { ...expected, artifactSha256: digest, appId, versionId, buildId }, token)
}

export async function versionLocalizations(versionId, token, fetch = getJson) {
  const items = await pages(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations?fields%5BappStoreVersionLocalizations%5D=locale,whatsNew&limit=200`, token, fetch)
  if (items.length === 0) throw new Error('App Store version has no localizations')
  const result = new Map()
  const locales = new Set()
  for (const item of items) {
    const itemId = resourceId(item)
    const locale = item.attributes?.locale
    const whatsNew = item.attributes?.whatsNew ?? null
    if (typeof locale !== 'string' || !locale || locales.has(locale) || result.has(itemId) || (whatsNew !== null && typeof whatsNew !== 'string')) {
      throw new Error('Invalid App Store localization')
    }
    locales.add(locale)
    result.set(itemId, { locale, whatsNew })
  }
  return result
}

async function requireReleaseNotes(versionId, token, fetch) {
  if (!releaseNotesMatch(versionId, await versionLocalizations(versionId, token, fetch))) {
    throw new Error('App release notes are missing or differ from the approved text')
  }
}

const reviewItems = (submissionId, token, fetch) =>
  pages(`/v1/reviewSubmissions/${submissionId}/items?fields%5BreviewSubmissionItems%5D=state,appStoreVersion&include=appStoreVersion&limit=200`, token, fetch)

async function soleItem(submissionId, versionId, token, fetch) {
  const items = await reviewItems(submissionId, token, fetch)
  if (items.length !== 1) return false
  const relationships = items[0]?.relationships ?? {}
  if (typeof relationships !== 'object' || Array.isArray(relationships)) return false
  const otherData = Object.entries(relationships).some(
    ([name, value]) => name !== 'appStoreVersion' && value !== null && typeof value === 'object' && (value.data ?? null) !== null
  )
  return same(relationships.appStoreVersion?.data, { type: 'appStoreVersions', id: versionId }) && !otherData
}

/** Identify the exact app, prepared version and already-associated build. */
export async function preflight(number, token, fetch = getJson) {
  if (!matches(POSITIVE_PATTERN, number)) throw new Error('Invalid build number')
  numberFromBuild(`10${number}`)
  if (!matches(TOKEN_PATTERN, token)) throw new Error('Missing App Store Connect token')
  const appId = await findAppId(token, fetch)
  const versions = await pages(`/v1/apps/${appId}/appStoreVersions?filter%5Bplatform%5D=IOS&fields%5BappStoreVersions%5D=platform,versionString,appVersionState,releaseType&limit=200`, token, fetch)
  const found = versions.filter(item => item?.attributes?.versionString === versionName(number))
  if (found.length !== 1) throw new Error('Expected one prepared App Store version')
  const { platform, releaseType, appVersionState } = found[0].attributes
  if (
    platform !== 'IOS' ||
    releaseType !== 'AFTER_APPROVAL' ||
    !['PREPARE_FOR_SUBMISSION', 'READY_FOR_REVIEW', 'WAITING_FOR_REVIEW', 'IN_REVIEW'].includes(appVersionState)
  ) {
    throw new Error('Unexpected App Store version state or release settings')
  }
  const versionId = resourceId(found[0])
  const response = await fetch(`${API}/v1/appStoreVersions/${versionId}/build?fields%5Bbuilds%5D=version,processingState,expired`, token)
  const build = response?.data
  const attributes = build?.attributes ?? {}
  if (attributes.version !== `10${number}` || attributes.processingState !== 'VALID' || attributes.expired !== false) {
    throw new Error('App Store version does not reference the expected processed build')
  }
  return { appId, versionId, buildId: resourceId(build) }
}

export async function submissions(appId, token, fetch = getJson) {
  const states = ['READY_FOR_REVIEW', 'WAITING_FOR_REVIEW', 'IN_REVIEW', 'UNRESOLVED_ISSUES', 'CANCELING', 'COMPLETING', 'COMPLETE']
  const items = await pages(`/v1/apps/${appId}/reviewSubmissions?filter%5Bplatform%5D=IOS&limit=200`, token, fetch)
  return items.filter(item => {
    const { platform, state } = item?.attributes ?? {}
    if (platform !== 'IOS' || !states.includes(state)) throw new Error('Unexpected Apple review submission state')
    return state !== 'COMPLETE'
  })
}

export async function submit(
  { number, digest, sourceSha, runId, token, gcsToken },
  { fetch = getJson, send = mutate, claim = claimReview, get = gcsGet, record = gcsCreate } = {}
) {
  if (!matches(DIGEST_PATTERN, digest) || !matches(SHA_PATTERN, sourceSha) || !matches(RUN_ID_PATTERN, runId) || !matches(TOKEN_PATTERN, gcsToken)) {
    throw new Error('Invalid review reservation arguments')
  }
  const target = await preflight(number, token, fetch)
  const { appId, versionId, buildId } = target
  await requireReleaseNotes(versionId, token, fetch)
  let active = await submissions(appId, token, fetch)
  const owner = { platform: 'ios', environment: 'ua', sourceSha, runId, artifactSha256: digest, appId, versionId, buildId }
  const marker = `ios-review-submissions/${number}.json`
  let submissionId
  let hasTarget = false
  if (active.length > 0) {
    if (active.length !== 1) throw new Error('Existing active review submission requires reconciliation')
    submissionId = resourceId(active[0])
    const { state } = active[0].attributes
    hasTarget = await soleItem(submissionId, versionId, token, fetch)
    if (['WAITING_FOR_REVIEW', 'IN_REVIEW'].includes(state) && hasTarget) {
      return { submission_id: submissionId, already_submitted: true, published: false }
    }
    if (
      state !== 'READY_FOR_REVIEW' ||
      !same(await get(`ios-review-attempts/${number}.json`, gcsToken), owner) ||
      !same(await get(marker, gcsToken), { ...owner, submissionId }) ||
      (!hasTarget && (await reviewItems(submissionId, token, fetch)).length > 0)
    ) {
      throw new Error('Existing active review submission requires reconciliation')
    }
  } else {
    await claim({ number, sourceSha, runId, digest, appId, versionId, buildId, token: gcsToken })
    const create = { data: { type: 'reviewSubmissions', attributes: { platform: 'IOS' }, relationships: { app: { data: { type: 'apps', id: appId } } } } }
    const submission = (await send('/v1/reviewSubmissions', token, create, 'POST'))?.data
    submissionId = resourceId(submission)
    await record(marker, { ...owner, submissionId }, gcsToken)
    if (submission.attributes?.state !== 'READY_FOR_REVIEW') {
      throw new Error('New Apple submission state uncertain; reconcile before retry')
    }
  }
  if (!hasTarget) {
    const item = {
      data: {
        type: 'reviewSubmissionItems',
        relationships: {
          reviewSubmission: { data: { type: 'reviewSubmissions', id: submissionId } },
          appStoreVersion: { data: { type: 'appStoreVersions', id: versionId } }
        }
      }
    }
    await send('/v1/reviewSubmissionItems', token, item, 'POST')
  }
  if (!same(await preflight(number, token, fetch), target) || !(await soleItem(submissionId, versionId, token, fetch))) {
    throw new Error('Review submission contents changed; reconcile before retry')
  }
  await requireReleaseNotes(versionId, token, fetch)
  active = await submissions(appId, token, fetch)
  if (active.length !== 1 || resourceId(active[0]) !== submissionId || active[0].attributes.state !== 'READY_FOR_REVIEW') {
    throw new Error('Review submissions changed; reconcile before retry')
  }
  const body = { data: { type: 'reviewSubmissions', id: submissionId, attributes: { submitted: true } } }
  await send(`/v1/reviewSubmissions/${submissionId}`, token, body, 'PATCH')
  const current = (await fetch(`${API}/v1/reviewSubmissions/${submissionId}`, token))?.data
  if (resourceId(current) !== submissionId || !['WAITING_FOR_REVIEW', 'IN_REVIEW'].includes(current.attributes?.state)) {
    throw new Error('Apple submission result uncertain; reconcile before retry')
  }
  return { submission_id: submissionId, already_submitted: false, published: false }
}

/** Reject accidental CLI mutations outside the iOS production lock wrapper. */
export function requireIosLock(environment) {
  if (!matches(POSITIVE_PATTERN, environment.MOBILE_IOS_LOCK_GENERATION)) {
    throw new Error('Missing iOS production lock generation')
  }
}

if (isMain(import.meta.url)) {
  await runCli('App iOS review submission', async () => {
    requireIosLock(process.env)
    const { values } = cliArgs(['build-number', 'ipa-sha256'])
    const env = process.env
    const result = await submit({
      number: values['build-number'],
      digest: values['ipa-sha256'],
      sourceSha: env.MOBILE_SOURCE_SHA,
      runId: env.MOBILE_RUN_ID,
      token: env.MOBILE_ASC_TOKEN,
      gcsToken: env.MOBILE_GCS_ACCESS_TOKEN
    })
    console.log(sortedJson(result))
  })
}
