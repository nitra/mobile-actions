import { buckets, recordName } from './mobile-config.mjs'
import { HttpError, requestJson } from './http.mjs'
import { DIGEST_PATTERN, matches, POSITIVE_PATTERN, RUN_ID_PATTERN, same, SHA_PATTERN, TOKEN_PATTERN } from './cli.mjs'

export const API = 'https://storage.googleapis.com'
export const BUCKET = buckets.reservations
const JSON_HEADERS = { 'Content-Type': 'application/json' }

export const objectUrl = (name, bucket = BUCKET) => `${API}/storage/v1/b/${bucket}/o/${encodeURIComponent(name)}`

export function createUrl(name, bucket = BUCKET) {
  const query = new URLSearchParams({ uploadType: 'media', name, ifGenerationMatch: '0' })
  return `${API}/upload/storage/v1/b/${bucket}/o?${query}`
}

/** Read one marker; a missing object is null. */
export async function gcsGet(name, token) {
  try {
    return await requestJson(`${objectUrl(recordName(name))}?alt=media`, token)
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return null
    throw error
  }
}

/** Create a marker only when it does not exist yet. */
export async function gcsCreate(logicalName, value, token) {
  const name = recordName(logicalName)
  const result = await requestJson(createUrl(name), token, {
    method: 'POST',
    body: JSON.stringify(value),
    headers: JSON_HEADERS
  })
  if (result?.name !== name || !result.generation) throw new Error('Commit marker creation could not be verified')
}

export async function reservationRequest(url, token, { body } = {}) {
  try {
    return await requestJson(url, token, { method: body ? 'POST' : 'GET', body, headers: JSON_HEADERS })
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    if (error.status === 412) {
      throw new Error('Upload already attempted for this build; inspect the store before choosing a new number')
    }
    throw new Error(`Upload reservation request failed (${error.status})`)
  }
}

/** Check the existing reservation then atomically consume one upload attempt. */
export async function claimUpload(
  { number, environment, sourceSha, runId, digest, token, platform },
  { request = reservationRequest } = {}
) {
  if (
    !matches(POSITIVE_PATTERN, number) ||
    Number(number) > 2_100_000_000 ||
    !['ios', 'android'].includes(platform) ||
    !['dev', 'ua'].includes(environment) ||
    !matches(SHA_PATTERN, sourceSha) ||
    !matches(RUN_ID_PATTERN, runId) ||
    !matches(DIGEST_PATTERN, digest) ||
    !matches(TOKEN_PATTERN, token)
  ) {
    throw new Error('Invalid upload reservation inputs')
  }
  const expected = { platform, environment, sourceSha, runId }
  if (!same(await request(`${objectUrl(recordName(`${platform}/${number}.json`))}?alt=media`, token), expected)) {
    throw new Error('Mobile build reservation does not match this run')
  }
  const marker = recordName(`${platform}-upload-attempts/${number}.json`)
  const result = await request(createUrl(marker), token, {
    body: JSON.stringify({ ...expected, artifactSha256: digest })
  })
  if (result?.name !== marker || !result.generation) {
    throw new Error('Upload attempt could not be verified; do not retry this build number')
  }
}
