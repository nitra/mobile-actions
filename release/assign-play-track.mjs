#!/usr/bin/env node
/** Assign a verified App bundle to a track inside an existing uncommitted edit. */
import { cliArgs, DIGEST_PATTERN, EDIT_ID_PATTERN, matches, runCli, same, sortedJson, TOKEN_PATTERN } from './cli.mjs'
import { HttpError, requestJson } from './http.mjs'
import { getJson, ROOT, TRACKS, versionCode } from './inspect-play-edit.mjs'
import { isMain } from './is-main.mjs'
import { config, versionName } from './mobile-config.mjs'

class RejectedUpdate extends Error {}

/** Update only the fixed Play endpoint without following redirects. */
async function putJson(url, token, body) {
  try {
    return await requestJson(url, token, {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' }
    })
  } catch (error) {
    if (error instanceof HttpError) throw new RejectedUpdate(`Play track update failed (${error.status})`)
    throw error
  }
}

export function trackReleases(data, track) {
  if (data?.track !== track || !Array.isArray(data.releases ?? [])) throw new Error('Unexpected Play track response')
  return data.releases ?? []
}

export function releaseCodes(release) {
  if (typeof release !== 'object' || release === null || !Array.isArray(release.versionCodes ?? [])) {
    throw new Error('Invalid Play track release')
  }
  return (release.versionCodes ?? []).map(versionCode)
}

/** Require exactly the intended completed release and retained version codes. */
export function matchesDesired(releases, name, codes) {
  if (releases.length !== 1) return false
  const [release] = releases
  const actual = releaseCodes(release)
  return (
    release.status === 'completed' &&
    release.name === name &&
    actual.length === new Set(actual).size &&
    same(new Set(actual), codes) &&
    (release.userFraction ?? null) === null &&
    (release.countryTargeting ?? null) === null
  )
}

/** Assign the exact uploaded bundle; do not commit, submit or alter other tracks. */
export async function assign(editId, environment, number, bundleSha256, token, { fetch = getJson, put = putJson } = {}) {
  if (
    !matches(EDIT_ID_PATTERN, editId) ||
    !Object.hasOwn(TRACKS, environment) ||
    typeof number !== 'string' ||
    !matches(DIGEST_PATTERN, bundleSha256) ||
    !matches(TOKEN_PATTERN, token)
  ) {
    throw new Error('Invalid Play track assignment arguments')
  }
  const code = versionCode(number)
  const root = `${ROOT}/${editId}`
  if ((await fetch(root, token))?.id !== editId) throw new Error('Play edit identity mismatch')
  const data = await fetch(`${root}/bundles`, token)
  if (typeof data !== 'object' || data === null || !Array.isArray(data.bundles ?? []) || data.nextPageToken) {
    throw new Error('Invalid Play bundle list')
  }
  const found = (data.bundles ?? []).filter(bundle => bundle?.versionCode === code)
  if (found.length !== 1 || found[0].sha256 !== bundleSha256) {
    throw new Error('Play edit does not contain the expected bundle and SHA-256')
  }
  const track = TRACKS[environment]
  const url = `${root}/tracks/${track}`
  const before = trackReleases(await fetch(url, token), track)
  const retained = new Set()
  const replaceable = config.play?.replaceableDrafts?.[environment] ?? []
  for (const release of before) {
    const codes = releaseCodes(release)
    if (release.status === 'completed') {
      for (const value of codes) retained.add(value)
    } else if (release.status !== 'draft' || !replaceable.some(draft => same(draft, { codes, name: release.name }))) {
      // Чернетку, явно перелічену в конфігу застосунку, дозволено замінити.
      throw new Error('Track contains an unapproved draft or unfinished rollout')
    }
  }
  if ([...retained].some(existing => existing > code)) throw new Error('A newer version already exists on the target track')
  // Старі APK, які підтримують пристрої нижче мінімуму нового bundle, треба залишати в релізі.
  const legacy = config.play?.legacyCodes?.[environment] ?? []
  const desired = new Set([...legacy.filter(value => retained.has(value)), code])
  const desiredName = versionName(number)
  const outcome = {
    edit_id: editId,
    track,
    version_code: code,
    version_codes: [...desired].sort((a, b) => a - b),
    committed: false
  }
  if (matchesDesired(before, desiredName, desired)) return outcome
  const body = {
    track,
    releases: [{ name: desiredName, status: 'completed', versionCodes: outcome.version_codes.map(String) }]
  }
  let lost = false
  try {
    await put(url, token, body)
  } catch (error) {
    if (error instanceof RejectedUpdate) throw error
    lost = true
  }
  // Never blindly repeat a possibly applied update.
  if (!matchesDesired(trackReleases(await fetch(url, token), track), desiredName, desired)) {
    throw new Error(
      lost ? 'Track update result uncertain; inspect edit before retry' : 'Track update not verified; inspect edit before retry'
    )
  }
  return outcome
}

if (isMain(import.meta.url)) {
  await runCli('App Play track assignment', async () => {
    const { values } = cliArgs(['edit-id', 'environment', 'build-number', 'bundle-sha256'])
    const result = await assign(
      values['edit-id'],
      values.environment,
      values['build-number'],
      values['bundle-sha256'],
      process.env.MOBILE_PLAY_ACCESS_TOKEN
    )
    console.log(sortedJson(result))
  })
}
