import { env, exit } from 'node:process'
import { config } from './mobile-config.mjs'
import { isMain } from './is-main.mjs'

const MAX_BUILD = 2_100_000_000
const shared = config.sharedStorage
if ('sharedStorage' in config && (!shared || typeof shared !== 'object' || Array.isArray(shared) || Object.keys(shared).sort().join(',') !== 'app,bucket' ||
    typeof shared.app !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(shared.app) ||
    typeof shared.bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(shared.bucket))) throw new Error('Invalid shared storage configuration')
const BUCKET = shared ? shared.bucket : config.buckets.reservations
const reservationPrefix = platform => shared ? `apps/${shared.app}/${platform}/records/reservations/` : `${platform}/`
const API = 'https://storage.googleapis.com'
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const RUN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const FLOOR_PATTERN = /^[1-9]\d*$/
const NEWLINE_PATTERN = /[\r\n]/
const OBJECT_PATTERNS = { android: /^android\/([1-9]\d*)\.json$/, ios: /^ios\/([1-9]\d*)\.json$/ }

/**
 * Reserve one build number in an append-only GCS bucket.
 * The caller must obtain floor from a fresh, complete store query before calling.
 * @param {object} options Reservation inputs and an injectable HTTP transport.
 * @param {string} options.platform Mobile platform.
 * @param {string} options.environment Deployment environment.
 * @param {string} options.sourceSha Exact source commit.
 * @param {string} options.runId CI run identifier.
 * @param {string} options.floor Store-verified next number.
 * @param {string} options.token Short-lived GCS access token.
 * @param {typeof globalThis.fetch} [options.fetchFn] HTTP transport.
 * @returns {Promise<number>} Reserved build number.
 */
export async function reserveBuildNumber({
  platform,
  environment,
  sourceSha,
  runId,
  floor,
  token,
  fetchFn = globalThis.fetch
}) {
  validateReservation({ platform, environment, sourceSha, runId, floor, token })

  const headers = { Authorization: `Bearer ${token}` }
  const prefix = reservationPrefix(platform)

  let ambiguousFailures = 0
  for (let attempt = 0; attempt < 64; attempt++) {
    const number = Math.max(Number(floor), (await highestReservation(platform, headers, fetchFn)) + 1)
    if (number > MAX_BUILD) throw new Error('No supported build number remains')
    const name = `${prefix}${number}.json`
    const url = new globalThis.URL(`${API}/upload/storage/v1/b/${BUCKET}/o`)
    url.searchParams.set('uploadType', 'media')
    url.searchParams.set('name', name)
    url.searchParams.set('ifGenerationMatch', '0')
    let response
    try {
      response = await fetchFn(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform, environment, sourceSha, runId }),
        signal: globalThis.AbortSignal.timeout(30_000)
      })
    } catch {
      // A timeout may happen after creation. Re-list; never reuse an existing object.
      ambiguousFailures++
      if (ambiguousFailures >= 3) throw new Error('Reservation result is uncertain after repeated network failures')
      continue
    }
    ambiguousFailures = 0
    if (response.status === 412) continue
    if (!response.ok) throw new Error(`Reservation creation failed (${response.status})`)
    const result = await response.json()
    if (result?.name !== name || !result.generation) throw new Error('Reservation creation could not be verified')
    return number
  }
  throw new Error('Could not reserve a build number after repeated collisions or timeouts')
}

/**
 * Validate the inputs before creating a reservation.
 * @param {object} options Reservation inputs.
 * @param {string} options.platform Mobile platform.
 * @param {string} options.environment Deployment environment.
 * @param {string} options.sourceSha Exact source commit.
 * @param {string} options.runId CI run identifier.
 * @param {string} options.floor Store-verified next number.
 * @param {string} options.token Short-lived GCS access token.
 */
function validateReservation({ platform, environment, sourceSha, runId, floor, token }) {
  if (!['android', 'ios'].includes(platform)) throw new Error('Invalid platform')
  if (!['dev', 'ua'].includes(environment)) throw new Error('Invalid environment')
  if (!SHA_PATTERN.test(sourceSha || '')) throw new Error('Invalid source SHA')
  if (!RUN_ID_PATTERN.test(runId || '')) throw new Error('Invalid run ID')
  if (!FLOOR_PATTERN.test(String(floor)) || !Number.isSafeInteger(Number(floor)) || Number(floor) > MAX_BUILD) {
    throw new Error('Invalid store-verified floor')
  }
  if (!token || NEWLINE_PATTERN.test(token)) throw new Error('Missing access token')
}

/**
 * Find the highest reserved number across all listing pages.
 * @param {string} platform Mobile platform.
 * @param {object} headers Authorization headers.
 * @param {typeof globalThis.fetch} fetchFn HTTP transport.
 * @returns {Promise<number>} Highest reserved number, or zero when none exists.
 */
async function highestReservation(platform, headers, fetchFn) {
  let highest = 0
  let pageToken
  const seen = new Set()
  do {
    const url = new globalThis.URL(`${API}/storage/v1/b/${BUCKET}/o`)
    url.searchParams.set('prefix', reservationPrefix(platform))
    url.searchParams.set('fields', 'items(name),nextPageToken')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetchFn(url, { headers, signal: globalThis.AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`Reservation listing failed (${response.status})`)
    const data = await response.json()
    if (!data || (data.items !== undefined && !Array.isArray(data.items)))
      throw new Error('Invalid reservation listing')
    for (const item of data.items || []) highest = Math.max(highest, reservationNumber(platform, item))
    pageToken = data.nextPageToken
    if (pageToken !== undefined && (typeof pageToken !== 'string' || !pageToken || seen.has(pageToken))) {
      throw new Error('Invalid reservation listing cursor')
    }
    if (pageToken) seen.add(pageToken)
  } while (pageToken)
  return highest
}

/**
 * Extract and validate the number from a reservation object.
 * @param {string} platform Mobile platform.
 * @param {object} item GCS object metadata.
 * @param {string} item.name GCS object name.
 * @returns {number} Reserved build number.
 */
function reservationNumber(platform, item) {
  const name = item?.name || ''
  const prefix = reservationPrefix(platform)
  const match = name.startsWith(prefix) ? OBJECT_PATTERNS[platform].exec(`${platform}/${name.slice(prefix.length)}`) : null
  if (!match) throw new Error('Unexpected object in reservation prefix')
  const number = Number(match[1])
  if (!Number.isSafeInteger(number) || number > MAX_BUILD) throw new Error('Reserved build number exceeds limit')
  return number
}

if (isMain(import.meta.url)) {
  try {
    const number = await reserveBuildNumber({
      platform: env.MOBILE_VERSION_PLATFORM,
      environment: env.MOBILE_ENV,
      sourceSha: env.MOBILE_SOURCE_SHA,
      runId: env.MOBILE_RUN_ID,
      floor: env.MOBILE_VERSION_FLOOR,
      token: env.MOBILE_GCS_ACCESS_TOKEN
    })
    globalThis.console.log(number)
  } catch (error) {
    globalThis.console.error(error.message)
    exit(1)
  }
}
