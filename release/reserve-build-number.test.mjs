import { expect, test } from 'bun:test'
import { reserveBuildNumber } from './reserve-build-number.mjs'

const input = {
  platform: 'android',
  environment: 'dev',
  sourceSha: 'a'.repeat(40),
  runId: 'run-42',
  floor: '109',
  token: 'test-token'
}

/**
 * Simulate the GCS list and conditional insert operations.
 * @param {object} options Failure injection.
 * @param {boolean} [options.loseFirstResponse] Lose the first create response.
 * @param {boolean} [options.loseEveryResponse] Lose all create responses.
 * @returns {object} Fake transport and saved objects.
 */
function fakeStorage({ loseFirstResponse = false, loseEveryResponse = false } = {}) {
  const objects = new Map()
  let lost = false
  let uploads = 0
  const fetchFn = (url, options) => {
    if (options.headers.Authorization !== 'Bearer test-token') throw new Error('Missing authorization')
    if (options.method !== 'POST') {
      const prefix = url.searchParams.get('prefix')
      return globalThis.Response.json({
        items: [...objects.keys()].filter(name => name.startsWith(prefix)).map(name => ({ name }))
      })
    }
    uploads++
    const name = url.searchParams.get('name')
    if (url.searchParams.get('ifGenerationMatch') !== '0') throw new Error('Missing conditional create')
    if (objects.has(name)) return new globalThis.Response(null, { status: 412 })
    objects.set(name, JSON.parse(options.body))
    if (loseEveryResponse || (loseFirstResponse && !lost)) {
      lost = true
      throw new Error('Response lost after creation')
    }
    return globalThis.Response.json({ name, generation: String(uploads) })
  }
  return { fetchFn, objects }
}

test('reserves unique Android numbers concurrently and keeps platforms independent', async () => {
  const { fetchFn, objects } = fakeStorage()
  const numbers = await Promise.all(Array.from({ length: 4 }, () => reserveBuildNumber({ ...input, fetchFn })))
  expect(numbers.toSorted((a, b) => a - b)).toEqual([109, 110, 111, 112])
  expect(await reserveBuildNumber({ ...input, platform: 'ios', environment: 'ua', fetchFn })).toBe(109)
  expect(objects.get('android/109.json')).toEqual({
    platform: 'android',
    environment: 'dev',
    sourceSha: input.sourceSha,
    runId: input.runId
  })
})

test('a lost create response consumes its number before a retry', async () => {
  const { fetchFn, objects } = fakeStorage({ loseFirstResponse: true })
  expect(await reserveBuildNumber({ ...input, fetchFn })).toBe(110)
  expect([...objects.keys()]).toEqual(['android/109.json', 'android/110.json'])
})

test('limits repeated uncertain uploads without reusing a number', async () => {
  const { fetchFn, objects } = fakeStorage({ loseEveryResponse: true })
  await expect(reserveBuildNumber({ ...input, fetchFn })).rejects.toThrow('uncertain')
  expect([...objects.keys()]).toEqual(['android/109.json', 'android/110.json', 'android/111.json'])
})

test('rejects invalid floors and untrusted inputs before contacting storage', async () => {
  for (const change of [
    { floor: '0' },
    { floor: '01' },
    { floor: '2100000001' },
    { sourceSha: 'deadbeef' },
    { environment: 'prod' },
    { platform: '../ios' },
    { token: '' }
  ]) {
    await expect(
      reserveBuildNumber({
        ...input,
        ...change,
        fetchFn: () => {
          throw new Error('unexpected request')
        }
      })
    ).rejects.toThrow()
  }
})

test('does not reserve after a failed or malformed listing', async () => {
  for (const response of [
    new globalThis.Response(null, { status: 403 }),
    globalThis.Response.json({ items: [{ name: 'android/unexpected' }] })
  ]) {
    let calls = 0
    const fetchFn = () => {
      calls++
      return response
    }
    await expect(reserveBuildNumber({ ...input, fetchFn })).rejects.toThrow()
    expect(calls).toBe(1)
  }
})

/**
 * Simulate paginated reservation listing and creation.
 * @param {object} url GCS request URL.
 * @param {object} options Request options.
 * @param {string} [options.method] HTTP method.
 * @returns {object} Simulated GCS response.
 */
function paginationFetch(url, options) {
  if (options.method === 'POST') {
    const name = url.searchParams.get('name')
    return globalThis.Response.json({ name, generation: '1' })
  }
  return url.searchParams.has('pageToken')
    ? globalThis.Response.json({ items: [{ name: 'android/130.json' }] })
    : globalThis.Response.json({ items: [{ name: 'android/110.json' }], nextPageToken: 'next' })
}

test('reads every listing page before selecting a number', async () => {
  expect(await reserveBuildNumber({ ...input, fetchFn: paginationFetch })).toBe(131)
})
