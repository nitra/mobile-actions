#!/usr/bin/env node
/** Create the next App iOS App Store version with the exact processed build. */
import { cliArgs, DIGEST_PATTERN, matches, POSITIVE_PATTERN, RUN_ID_PATTERN, runCli, same, SHA_PATTERN, sortedJson, TOKEN_PATTERN } from './cli.mjs'
import { gcsCreate, gcsGet } from './gcs.mjs'
import { resourceId } from './inspect-ios-build.mjs'
import { isMain } from './is-main.mjs'
import { findAppId, getJson, numberFromBuild, pages } from './ios-store-floor.mjs'
import { mutate, preflight, releaseNotesMatch, requireIosLock, submissions, versionLocalizations } from './submit-ios-review.mjs'
import { config, versionName, versionPrefix } from './mobile-config.mjs'

export async function claimVersion(
  { number, sourceSha, runId, digest, appId, buildId, token },
  { get = gcsGet, create = gcsCreate } = {}
) {
  const expected = { platform: 'ios', environment: 'ua', sourceSha, runId }
  if (!same(await get(`ios/${number}.json`, token), expected)) throw new Error('iOS build reservation does not match this run')
  if (!same(await get(`ios-upload-attempts/${number}.json`, token), { ...expected, artifactSha256: digest })) {
    throw new Error('iOS upload marker does not match this artifact')
  }
  await create(`ios-version-attempts/${number}.json`, { ...expected, artifactSha256: digest, appId, buildId }, token)
}

async function findAppAndBuild(number, token, fetch) {
  if (!matches(POSITIVE_PATTERN, number)) throw new Error('Invalid build number')
  numberFromBuild(`10${number}`)
  if (!matches(TOKEN_PATTERN, token)) throw new Error('Missing App Store Connect token')
  const appId = await findAppId(token, fetch)
  const builds = await pages(`/v1/apps/${appId}/builds?fields%5Bbuilds%5D=version,processingState,expired&limit=200`, token, fetch)
  const found = builds.filter(build => build?.attributes?.version === `10${number}`)
  if (found.length !== 1) throw new Error('Expected exactly one App build')
  const { processingState, expired } = found[0].attributes
  if (processingState !== 'VALID' || expired !== false) throw new Error('App build is not processed or has expired')
  return { appId, buildId: resourceId(found[0]) }
}

async function storeVersions(appId, token, fetch) {
  const items = await pages(`/v1/apps/${appId}/appStoreVersions?filter%5Bplatform%5D=IOS&fields%5BappStoreVersions%5D=platform,versionString,appVersionState,releaseType&limit=200`, token, fetch)
  if (items.some(item => item?.attributes?.platform !== 'IOS')) throw new Error('Unexpected App Store version platform')
  return items
}

/** True when a distributed `major.minor[.patch]` version is not older than <versionPrefix>.<number>. */
function notOlder(value, number) {
  const parts = value.split('.').map(Number)
  const [major, minor, patch = 0] = parts
  const [ownMajor, ownMinor] = versionPrefix.split('.').map(Number)
  if (major !== ownMajor) return major > ownMajor
  if (minor !== ownMinor) return minor > ownMinor
  return patch >= number
}

export async function prepare(
  { number, digest, sourceSha, runId, token, gcsToken },
  { fetch = getJson, send = mutate, claim = claimVersion } = {}
) {
  if (!matches(DIGEST_PATTERN, digest) || !matches(SHA_PATTERN, sourceSha) || !matches(RUN_ID_PATTERN, runId) || !matches(TOKEN_PATTERN, gcsToken)) {
    throw new Error('Invalid iOS version reservation arguments')
  }
  const { appId, buildId } = await findAppAndBuild(number, token, fetch)
  const current = await storeVersions(appId, token, fetch)
  const found = current.filter(item => item.attributes.versionString === versionName(number))
  if (found.length > 1) throw new Error('Duplicate target App Store versions')
  const summary = (versionId, existed) => ({
    app_id: appId, version_id: versionId, build_id: buildId, already_existed: existed, metadata_complete_verified: false
  })
  if (found.length === 1) {
    const existing = await preflight(number, token, fetch)
    if (!same(existing, { appId, versionId: resourceId(found[0]), buildId })) {
      throw new Error('Existing App Store version does not match the App build')
    }
    return summary(existing.versionId, true)
  }
  const ready = current.filter(item => item.attributes.appVersionState === 'READY_FOR_DISTRIBUTION')
  if (ready.length === 0) throw new Error('No distributed iOS version found')
  // App Store Connect can report several historical versions as ready for distribution.
  for (const item of ready) {
    const value = item.attributes.versionString
    if (!matches(/^\d+(?:\.\d+){1,2}$/, value)) throw new Error('Unexpected distributed App Store version format')
    if (notOlder(value, Number(number))) throw new Error('Target App Store version is not newer than every distributed version')
  }
  if ((await submissions(appId, token, fetch)).length > 0) throw new Error('An active Apple review submission requires reconciliation')
  const migration = config.apple?.draftMigration
  let draft
  if (migration !== undefined) {
    if (!matches(/^[A-Za-z0-9-]+$/, migration?.id) || !matches(/^\d+(?:\.\d+){1,2}$/, migration?.fromVersion)) {
      throw new Error('Invalid configured App Store draft migration')
    }
    draft = current.find(item => item.id === migration.id)
    if (!draft) throw new Error('Configured App Store draft not found')
    if (draft.attributes.appVersionState === 'PREPARE_FOR_SUBMISSION') {
      if (draft.attributes.versionString !== migration.fromVersion || draft.attributes.releaseType !== 'AFTER_APPROVAL') {
        throw new Error('Configured App Store draft changed; reconcile before migration')
      }
      const build = await fetch(`https://api.appstoreconnect.apple.com/v1/appStoreVersions/${migration.id}/build`, token)
      if (build?.data !== null) throw new Error('Configured App Store draft already has a build')
      if (!releaseNotesMatch(migration.id, await versionLocalizations(migration.id, token, fetch))) {
        throw new Error('Configured App Store draft release notes changed')
      }
    } else {
      draft = null
    }
  }
  await claim({ number, sourceSha, runId, digest, appId, buildId, token: gcsToken })
  if (draft) {
    const body = { data: {
      type: 'appStoreVersions', id: migration.id,
      attributes: { versionString: versionName(number) },
      relationships: { build: { data: { type: 'builds', id: buildId } } }
    } }
    const updated = resourceId((await send(`/v1/appStoreVersions/${migration.id}`, token, body, 'PATCH'))?.data)
    if (updated !== migration.id || !same(await preflight(number, token, fetch), { appId, versionId: migration.id, buildId })) {
      throw new Error('Migrated App Store draft could not be verified')
    }
    return summary(migration.id, true)
  }
  const body = {
    data: {
      type: 'appStoreVersions',
      attributes: { platform: 'IOS', versionString: versionName(number), releaseType: 'AFTER_APPROVAL' },
      relationships: { app: { data: { type: 'apps', id: appId } }, build: { data: { type: 'builds', id: buildId } } }
    }
  }
  const versionId = resourceId((await send('/v1/appStoreVersions', token, body, 'POST'))?.data)
  if (!same(await preflight(number, token, fetch), { appId, versionId, buildId })) {
    throw new Error('Created App Store version could not be verified')
  }
  return summary(versionId, false)
}

if (isMain(import.meta.url)) {
  await runCli('App iOS version preparation', async () => {
    requireIosLock(process.env)
    const { values } = cliArgs(['build-number', 'ipa-sha256'])
    const env = process.env
    const result = await prepare({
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
