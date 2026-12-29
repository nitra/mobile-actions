#!/usr/bin/env node
/** Inspect an existing App Play edit without changing or committing it. */
import { EDIT_ID_PATTERN, isObject, matches, POSITIVE_PATTERN, runCli, sortedJson } from './cli.mjs'
import { HttpError, requestJson } from './http.mjs'
import { isMain } from './is-main.mjs'
import { config } from './mobile-config.mjs'

export const ROOT = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${config.appId}/edits`
export const MAX_VERSION = 2_100_000_000
export const TRACKS = { dev: 'internal', ua: 'production' }

/** Fetch an API response without forwarding the token through a redirect. */
export async function getJson(url, token) {
  try {
    return await requestJson(url, token)
  } catch (error) {
    if (error instanceof HttpError) throw new Error(`Google Play API request failed (${error.status})`)
    throw error
  }
}

/** Accept only canonical positive Android version codes. */
export function versionCode(value) {
  if (!['string', 'number'].includes(typeof value) || !POSITIVE_PATTERN.test(String(value))) {
    throw new Error('Invalid Play version code')
  }
  const number = Number(value)
  if (number > MAX_VERSION) throw new Error('Play version code exceeds Android limit')
  return number
}

function listOf(result, key, message) {
  if (!isObject(result) || !Array.isArray(result[key] ?? []) || result.nextPageToken) throw new Error(message)
  return result[key] ?? []
}

/** Summarize current edit contents, not complete store or console history. */
export async function inspectEdit(editId, token, { fetch = getJson } = {}) {
  if (!matches(EDIT_ID_PATTERN, editId)) throw new Error('Invalid Play edit ID')
  if (!token || /[\r\n]/.test(token)) throw new Error('Missing Play access token')
  const url = `${ROOT}/${editId}`
  const edit = await fetch(url, token)
  if (edit?.id !== editId) throw new Error('Play edit identity mismatch')
  const versions = new Set()
  for (const kind of ['apks', 'bundles']) {
    for (const item of listOf(await fetch(`${url}/${kind}`, token), kind, `Invalid Play ${kind} response`)) {
      if (!isObject(item)) throw new Error(`Invalid Play ${kind} entry`)
      versions.add(versionCode(item.versionCode))
    }
  }
  const tracks = listOf(await fetch(`${url}/tracks`, token), 'tracks', 'Invalid Play tracks response').map(track => {
    if (!isObject(track) || typeof track.track !== 'string' || !Array.isArray(track.releases ?? [])) {
      throw new Error('Invalid Play track')
    }
    const releases = (track.releases ?? []).map(release => {
      if (!isObject(release) || typeof release.status !== 'string' || !Array.isArray(release.versionCodes ?? [])) {
        throw new Error('Invalid Play release')
      }
      const codes = (release.versionCodes ?? []).map(versionCode)
      for (const code of codes) versions.add(code)
      return { status: release.status, version_codes: codes }
    })
    return { track: track.track, releases }
  })
  return {
    edit_id: editId,
    current_version_codes: [...versions].sort((a, b) => a - b),
    tracks,
    complete_store_history_verified: false,
    console_pending_changes_verified: false
  }
}

if (isMain(import.meta.url)) {
  await runCli('App Play edit inspection', async () => {
    if (process.argv.length !== 3) throw new Error('Expected an existing Play edit ID')
    console.log(sortedJson(await inspectEdit(process.argv[2], process.env.MOBILE_PLAY_ACCESS_TOKEN)))
  })
}
