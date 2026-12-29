#!/usr/bin/env node
/** Read App Play track release lifecycle states without creating an edit. */
import { cliArgs, matches, runCli, sortedJson, TOKEN_PATTERN } from './cli.mjs'
import { getJson, TRACKS, versionCode } from './inspect-play-edit.mjs'
import { isMain } from './is-main.mjs'
import { config } from './mobile-config.mjs'

const ROOT = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${config.appId}/tracks`
const STATES = new Set(
  ['UNSPECIFIED', 'DRAFT', 'NOT_SENT_FOR_REVIEW', 'IN_REVIEW', 'APPROVED_NOT_PUBLISHED', 'NOT_APPROVED', 'PUBLISHED'].map(
    state => `RELEASE_LIFECYCLE_STATE_${state}`
  )
)

/** Report matching releases without claiming rollout, complete history or console state. */
export async function inspect(environment, number, token, { fetch = getJson } = {}) {
  if (!Object.hasOwn(TRACKS, environment) || typeof number !== 'string') {
    throw new Error('Invalid release inspection arguments')
  }
  const code = versionCode(number)
  if (!matches(TOKEN_PATTERN, token)) throw new Error('Missing Play access token')
  const track = TRACKS[environment]
  const result = await fetch(`${ROOT}/${track}/releases`, token)
  if (typeof result !== 'object' || result === null || !Array.isArray(result.releases ?? []) || result.nextPageToken) {
    throw new Error('Invalid Play release list')
  }
  const releases = result.releases ?? []
  if (releases.length > 20) throw new Error('Unexpected Play release list size')
  const found = []
  for (const release of releases) {
    if (release?.track !== track) throw new Error('Unexpected Play release track')
    const state = release.releaseLifecycleState
    const artifacts = release.activeArtifacts ?? []
    if (!STATES.has(state) || !Array.isArray(artifacts)) throw new Error('Invalid Play release state')
    const versions = artifacts.map(artifact => {
      if (!Number.isInteger(artifact?.versionCode)) throw new Error('Invalid Play release artifact')
      return versionCode(artifact.versionCode)
    })
    if (versions.includes(code)) found.push({ state, version_codes: versions })
  }
  return {
    environment,
    track,
    version_code: code,
    matches: found,
    complete_store_history_verified: false,
    console_pending_changes_verified: false,
    full_rollout_verified: false,
    device_availability_verified: false
  }
}

if (isMain(import.meta.url)) {
  await runCli('App Play release inspection', async () => {
    const { values } = cliArgs(['environment', 'build-number'])
    const result = await inspect(values.environment, values['build-number'], process.env.MOBILE_PLAY_ACCESS_TOKEN)
    console.log(sortedJson(result))
  })
}
