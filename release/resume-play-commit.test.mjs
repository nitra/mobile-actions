import { expect, test } from 'bun:test'
import { latestSafeAttempt, resume } from './resume-play-commit.mjs'

const sha = 'a'.repeat(40)
const digest = 'b'.repeat(64)
const reservation = { platform: 'android', environment: 'ua', sourceSha: sha, runId: 'run-1' }
const attempt = { ...reservation, artifactSha256: digest, editId: 'edit-1', versionCodes: [100, 109] }
const identity = { number: '109', environment: 'ua', sourceSha: sha, runId: 'run-1', digest }

function play() {
  const state = {
    events: [],
    objects: {
      'android/109.json': reservation,
      'android-upload-attempts/109.json': { ...reservation, artifactSha256: digest },
      'android-commit-attempts/109/1.json': attempt,
      'android-commit-attempts/109/1-not-committed.json': { reason: 'CHANGES_ALREADY_IN_REVIEW' }
    },
    track: { track: 'production', releases: [{ name: '1.0.109', status: 'completed', versionCodes: ['100', '109'] }] }
  }
  const get = async (name, token) => (expect(token).toBe('gcs-token'), state.objects[name] ?? null)
  state.last = input => latestSafeAttempt(input, { get })
  state.resume = ({ lockGeneration = '123', ...options } = {}) =>
    resume(
      { ...identity, playToken: 'play-token', gcsToken: 'gcs-token', lockGeneration },
      {
        lastAttempt: state.last,
        getEdit: async edit => (state.events.push(['edit', edit]), { id: edit }),
        fetch: async url => (expect(url).toEndWith('/edit-1/tracks/production'), state.track),
        commit: async input => (state.events.push(['commit', input.editId, input.codes]), { committed: true }),
        ...options
      }
    )
  return state
}

test('retries the exact edit only after a proven non-commit', async () => {
  const state = play()
  const result = await state.resume()
  expect(result.status).toBe('commit_attempted')
  expect(result.commit.committed).toBe(true)
  expect(state.events).toEqual([['edit', 'edit-1'], ['commit', 'edit-1', ['100', '109']]])
})

test('a missing edit requires store reconciliation', async () => {
  const state = play()
  await expect(state.resume({ getEdit: async () => null })).rejects.toThrow('reconcile store state')
  expect(state.events).toEqual([])
})

test('an unresolved attempt or a changed track never commits', async () => {
  const state = play()
  delete state.objects['android-commit-attempts/109/1-not-committed.json']
  await expect(state.resume()).rejects.toThrow('unresolved')
  expect(state.events).toEqual([])
  state.objects['android-commit-attempts/109/1-not-committed.json'] = { reason: 'CHANGES_ALREADY_IN_REVIEW' }
  for (const codes of [['100', '110'], ['99', '109']]) {
    state.track.releases[0].versionCodes = codes
    await expect(state.resume()).rejects.toThrow('track changed')
  }
  expect(state.events.every(([kind]) => kind === 'edit')).toBe(true)
})

test('the latest attempt must have a safe outcome', async () => {
  const state = play()
  state.objects['android-commit-attempts/109/2.json'] = { ...attempt }
  await expect(state.resume()).rejects.toThrow('unresolved')
  state.objects['android-commit-attempts/109/2-not-committed.json'] = { reason: 'CHANGES_ALREADY_IN_REVIEW' }
  expect((await state.last({ ...identity, token: 'gcs-token' })).editId).toBe('edit-1')
})

test('requires the lock before reading any state', async () => {
  const state = play()
  await expect(state.resume({ lockGeneration: '' })).rejects.toThrow('missing lock')
  expect(state.events).toEqual([])
})
