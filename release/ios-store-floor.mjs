#!/usr/bin/env node
/** Read App build history from App Store Connect and print the next safe floor. */
import { matches, runCli } from './cli.mjs'
import { HttpError, requestJson } from './http.mjs'
import { isMain } from './is-main.mjs'
import { config } from './mobile-config.mjs'

export const API = 'https://api.appstoreconnect.apple.com'
export const BUNDLE_ID = config.appId
export const MAX_BUILD = 2_100_000_000
export const APPS_PATH = `/v1/apps?filter%5BbundleId%5D=${BUNDLE_ID}&fields%5Bapps%5D=bundleId&limit=200`

/** Fetch JSON without forwarding credentials through HTTP redirects. */
export async function getJson(url, token) {
  try {
    return await requestJson(url, token)
  } catch (error) {
    if (error instanceof HttpError) throw new Error(`App Store Connect request failed (${error.status})`)
    throw error
  }
}

/** Fetch every page from the expected API path, rejecting redirects and loops. */
export async function pages(path, token, fetch = getJson) {
  let url = API + path
  const expectedPath = new URL(url).pathname
  const seen = new Set()
  const result = []
  while (url) {
    const parsed = URL.canParse(url) ? new URL(url) : null
    if (
      parsed?.protocol !== 'https:' ||
      parsed.host !== 'api.appstoreconnect.apple.com' ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== expectedPath
    ) {
      throw new Error('Unexpected App Store Connect pagination URL')
    }
    if (parsed.hash || seen.has(url) || seen.size >= 10_000) throw new Error('Invalid App Store Connect pagination')
    seen.add(url)
    const page = await fetch(url, token)
    if (!Array.isArray(page?.data) || typeof page.links !== 'object' || page.links === null || Array.isArray(page.links)) {
      throw new Error('Invalid App Store Connect response')
    }
    result.push(...page.data)
    url = page.links.next ?? null
    if (url !== null && (typeof url !== 'string' || !url)) throw new Error('Invalid App Store Connect next link')
  }
  return result
}

/** Map current build versions and safely account for legacy values below 101. */
export function numberFromBuild(value) {
  // All future values in the 10<positive integer> scheme are at least 101.
  if (matches(/^[1-9]\d*$/, value) && Number(value) <= 100) return 0
  // Numbers an application released before this pipeline, in its own older format.
  const legacy = config.apple?.legacyBuild
  if (legacy && matches(new RegExp(legacy.pattern), value) && Number(value) <= legacy.max) return 0
  if (!matches(/^10[1-9]\d*$/, value)) throw new Error('Unexpected iOS build number format; inspect the store history')
  const number = Number(value.slice(2))
  if (number > MAX_BUILD) throw new Error('iOS build number exceeds the supported range')
  return number
}

/** The one App Store Connect app with the configured bundle ID. */
export async function findAppId(token, fetch = getJson) {
  const apps = (await pages(APPS_PATH, token, fetch)).filter(app => app?.attributes?.bundleId === BUNDLE_ID)
  if (apps.length !== 1) {
    throw new Error('Expected exactly one App app in App Store Connect')
  }
  if (!matches(/^[A-Za-z0-9-]+$/, apps[0].id)) throw new Error('Invalid App Store Connect app ID')
  return apps[0].id
}

/** Use processed builds and build uploads, including pending processing. */
export async function nextFloor(token, fetch = getJson) {
  if (!token || /[\r\n]/.test(token)) throw new Error('Missing App Store Connect token')
  const appId = await findAppId(token, fetch)
  const builds = await pages(`/v1/apps/${appId}/builds?fields%5Bbuilds%5D=version&limit=200`, token, fetch)
  const uploads = await pages(`/v1/apps/${appId}/buildUploads?fields%5BbuildUploads%5D=cfBundleVersion&limit=200`, token, fetch)
  const numbers = [
    ...builds.map(build => numberFromBuild(build?.attributes?.version)),
    ...uploads.map(upload => numberFromBuild(upload?.attributes?.cfBundleVersion))
  ]
  const highest = numbers.reduce((max, number) => Math.max(max, number), -1)
  if (highest < 0 || highest >= MAX_BUILD) throw new Error('No verified next iOS build number is available')
  return Math.max(config.apple?.bootstrapFloor ?? 0, highest + 1)
}

if (isMain(import.meta.url)) {
  await runCli('App iOS store floor', async () => console.log(await nextFloor(process.env.MOBILE_ASC_TOKEN)))
}
