import { expect, test } from 'bun:test'
import { assign } from './assign-play-track.mjs'

const digest = 'a'.repeat(64)

function play(releases, track = 'production') {
  const state = { track: { track, releases }, writes: [] }
  state.fetch = async (url, token) => {
    expect(token).toBe('token')
    if (url.endsWith('/bundles')) return { bundles: [{ versionCode: 109, sha256: digest }] }
    if (url.endsWith(`/tracks/${track}`)) return state.track
    return { id: 'edit-1' }
  }
  state.put = async (_url, _token, body) => {
    state.writes.push(body)
    state.track = body
  }
  state.assign = ({ put = state.put, environment = 'ua', hash = digest } = {}) =>
    assign('edit-1', environment, '109', hash, 'token', { fetch: state.fetch, put })
  return state
}

const published = () => [
  { status: 'completed', versionCodes: ['100'] },
  { status: 'draft', name: '1.0.106', versionCodes: ['108'] }
]

test('replaces the published code and only the approved draft', async () => {
  const state = play(published())
  const result = await state.assign()
  expect(result.committed).toBe(false)
  expect(result.version_codes).toEqual([109])
  expect(state.writes[0].releases[0]).toMatchObject({ versionCodes: ['109'], status: 'completed' })
  await state.assign()
  expect(state.writes).toHaveLength(1)
})

test('rejects other drafts or releases in progress', async () => {
  for (const release of [
    { status: 'draft', name: 'other', versionCodes: ['108'] },
    { status: 'inProgress', versionCodes: ['108'] }
  ]) {
    const state = play([release])
    await expect(state.assign()).rejects.toThrow('unapproved')
    expect(state.writes).toEqual([])
  }
})

test('reconciles an uncertain response without repeating the update', async () => {
  const state = play(published())
  const put = async (...args) => {
    await state.put(...args)
    throw new Error('timeout')
  }
  expect((await state.assign({ put })).version_code).toBe(109)
  expect(state.writes).toHaveLength(1)
})

test('does not accept a partial or unobserved update after a timeout', async () => {
  const partial = play(published())
  const put = async (_url, _token, body) => {
    partial.track = {
      track: body.track,
      releases: [{ name: '1.0.109', status: 'completed', versionCodes: ['109'] }, published()[1]]
    }
    throw new Error('timeout')
  }
  await expect(partial.assign({ put })).rejects.toThrow('uncertain')
  let attempts = 0
  const lost = async () => {
    attempts++
    throw new Error('timeout')
  }
  await expect(play(published()).assign({ put: lost })).rejects.toThrow('uncertain')
  expect(attempts).toBe(1)
})

test('an existing completed version does not hide the approved draft', async () => {
  const releases = published()
  releases[0] = { status: 'completed', name: '1.0.109', versionCodes: ['100', '109'] }
  const state = play(releases)
  await state.assign()
  expect(state.writes).toHaveLength(1)
  expect(state.track.releases).toHaveLength(1)
})

test('dev targets internal and keeps the legacy code', async () => {
  const state = play([{ status: 'completed', versionCodes: ['17', '100'] }], 'internal')
  const result = await state.assign({ environment: 'dev' })
  expect(result.track).toBe('internal')
  expect(result.version_codes).toEqual([17, 109])
  expect(state.writes[0].track).toBe('internal')
})

test('rejects an unexpected bundle hash', async () => {
  const state = play(published())
  await expect(state.assign({ hash: 'b'.repeat(64) })).rejects.toThrow('expected bundle')
  expect(state.writes).toEqual([])
})
