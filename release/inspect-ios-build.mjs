#!/usr/bin/env node
/** Inspect an exact App build's TestFlight or App Store state without mutation. */
import { cliArgs, matches, runCli, sortedJson } from './cli.mjs'
import { isMain } from './is-main.mjs'
import { API, BUNDLE_ID, findAppId, getJson, numberFromBuild, pages } from './ios-store-floor.mjs'
import { config, versionName } from './mobile-config.mjs'

export function resourceId(resource) {
  if (!matches(/^[A-Za-z0-9-]+$/, resource?.id)) throw new Error('Invalid App Store Connect resource ID')
  return resource.id
}

export async function inspectBuild(version, environment, token, { fetch = getJson } = {}) {
  if (!['dev', 'ua'].includes(environment) || typeof version !== 'string') throw new Error('Invalid inspection arguments')
  const number = numberFromBuild(version)
  if (!token || /[\r\n]/.test(token)) throw new Error('Missing App Store Connect token')
  const appId = await findAppId(token, fetch)
  const builds = await pages(`/v1/apps/${appId}/builds?fields%5Bbuilds%5D=version,processingState,expired&limit=200`, token, fetch)
  const found = builds.filter(build => build?.attributes?.version === version)
  if (found.length !== 1) throw new Error('Expected exactly one matching App build')
  const buildId = resourceId(found[0])
  const { attributes } = found[0]
  if (typeof attributes.processingState !== 'string' || typeof attributes.expired !== 'boolean') {
    throw new Error('Missing build processing state')
  }
  const result = {
    bundle_id: BUNDLE_ID, app_id: appId, build_version: version, build_id: buildId,
    processing_state: attributes.processingState, expired: attributes.expired, environment
  }
  if (environment === 'dev') {
    const all = await pages(`/v1/apps/${appId}/betaGroups?fields%5BbetaGroups%5D=name,isInternalGroup,hasAccessToAllBuilds&limit=200`, token, fetch)
    const groups = all.filter(group => group?.attributes?.name === config.apple.testflightGroup)
    if (groups.length !== 1 || groups[0].attributes.isInternalGroup !== true) {
      throw new Error('Expected exactly one internal TestFlight group group')
    }
    const groupId = resourceId(groups[0])
    const groupBuilds = await pages(`/v1/betaGroups/${groupId}/builds?fields%5Bbuilds%5D=version&limit=200`, token, fetch)
    const detail = await fetch(`${API}/v1/builds/${buildId}/buildBetaDetail?fields%5BbuildBetaDetails%5D=internalBuildState`, token)
    const state = detail?.data?.attributes?.internalBuildState
    if (typeof state !== 'string') throw new Error('Missing internal beta state')
    const inGroup = groupBuilds.map(resourceId).includes(buildId)
    return {
      ...result,
      group: config.apple.testflightGroup,
      group_id: groupId,
      build_in_group: inGroup,
      internal_beta_state: state,
      available_to_group:
        inGroup && attributes.processingState === 'VALID' && !attributes.expired && state === 'IN_BETA_TESTING'
    }
  }
  const response = await fetch(`${API}/v1/builds/${buildId}/appStoreVersion?fields%5BappStoreVersions%5D=versionString,appVersionState,releaseType,downloadable`, token)
  const store = response?.data ?? null
  // Store state and downloadable do not prove availability in every territory or on a device.
  result.device_availability_verified = false
  if (store === null) return { ...result, app_store_version: null }
  const values = store.attributes ?? {}
  if (
    values.versionString !== versionName(number) ||
    typeof values.appVersionState !== 'string' ||
    typeof values.releaseType !== 'string' ||
    typeof values.downloadable !== 'boolean'
  ) {
    throw new Error('Invalid or mismatched App Store version state')
  }
  const { versionString, appVersionState, releaseType, downloadable } = values
  return { ...result, app_store_version: { id: resourceId(store), versionString, appVersionState, releaseType, downloadable } }
}

if (isMain(import.meta.url)) {
  await runCli('App iOS inspection', async () => {
    const { values } = cliArgs(['build-version', 'environment'])
    console.log(sortedJson(await inspectBuild(values['build-version'], values.environment, process.env.MOBILE_ASC_TOKEN)))
  })
}
