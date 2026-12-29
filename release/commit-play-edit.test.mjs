import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claimCommit, commit, main } from './commit-play-edit.mjs'
import { HttpError } from './http.mjs'

const sha = 'a'.repeat(40)
const digest = 'b'.repeat(64)
const reservation = { platform: 'android', environment: 'ua', sourceSha: sha, runId: 'run-1' }

function play() {
  const state = {
    events: [],
    objects: {
      'android/109.json': reservation,
      'android-upload-attempts/109.json': { ...reservation, artifactSha256: digest }
    }
  }
  const get = async name => state.objects[name] ?? null
  state.create = async (name, value) => {
    if (name in state.objects) throw new Error('Already exists')
    state.objects[name] = value
    state.events.push(['create', name])
  }
  state.claim = input => claimCommit(input, { get, create: state.create })
  state.fetch = async (url, token) => {
    expect(token).toBe('play-token')
    if (url.endsWith('/bundles')) return { bundles: [{ versionCode: 109, sha256: digest }] }
    if (url.endsWith('/tracks/production')) {
      return { track: 'production', releases: [{ name: '1.0.109', status: 'completed', versionCodes: ['100', '109'] }] }
    }
    return { id: 'edit-1' }
  }
  state.request = async (url, token, { data, method }) => {
    expect([token, data, method]).toEqual(['play-token', '', 'POST'])
    state.events.push(['request', url])
    return { id: 'edit-1' }
  }
  state.commit = ({ codes = ['100', '109'], ...options } = {}) =>
    commit(
      {
        editId: 'edit-1', environment: 'ua', number: '109', digest, codes, playToken: 'play-token', sourceSha: sha,
        runId: 'run-1', gcsToken: 'gcs-token'
      },
      { fetch: state.fetch, request: state.request, claim: state.claim, create: state.create, ...options }
    )
  return state
}

/** Play answers :validate, then fails the commit itself. */
const failingCommit = error => async url => {
  if (url.endsWith(':validate')) return { id: 'edit-1' }
  throw error
}

const conflict = new HttpError(400, JSON.stringify({ error: { details: [{ reason: 'CHANGES_ALREADY_IN_REVIEW' }] } }))

test('commits only after validation and an atomic claim', async () => {
  const state = play()
  const result = await state.commit()
  expect(result).toMatchObject({ committed: true, review_or_publication_verified: false })
  expect(state.events[0][1]).toEndWith(':validate')
  expect(state.events[1][0]).toBe('create')
  expect(state.events[2][1]).toEndWith(':commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW')
  expect(state.objects['android-commit-attempts/109/1-committed.json']).toEqual({ editId: 'edit-1' })
  await expect(state.commit()).rejects.toThrow('unresolved')
})

test('a known review conflict records a safe retry and allows the next attempt', async () => {
  const state = play()
  expect((await state.commit({ request: failingCommit(conflict) })).retryable_after_review).toBe(true)
  expect((await state.commit()).committed).toBe(true)
  expect(state.objects).toHaveProperty(['android-commit-attempts/109/2.json'])
})

test('a denied validation reports the message without the token and claims nothing', async () => {
  const state = play()
  const body = JSON.stringify({ error: { message: 'Production validation requires approval. play-token' } })
  const request = async () => {
    throw new HttpError(403, body)
  }
  const error = await state.commit({ request }).catch(caught => caught)
  expect(error.message).toMatch(/HTTP 403.*Production validation requires approval/)
  expect(error.message).not.toContain('play-token')
  expect(Object.keys(state.objects).some(name => name.startsWith('android-commit-attempts/'))).toBe(false)
})

test('a timeout or another HTTP error blocks unsafe retries', async () => {
  for (const [failure, message] of [[new Error('timeout'), 'uncertain'], [new HttpError(500), 'failed \\(500\\)']]) {
    const state = play()
    await expect(state.commit({ request: failingCommit(failure) })).rejects.toThrow(new RegExp(message))
    await expect(state.commit()).rejects.toThrow('unresolved')
  }
})

test('a failed success marker blocks a repeated commit', async () => {
  const state = play()
  const create = async (name, value) => {
    if (name.endsWith('-committed.json')) throw new Error('receipt write failed')
    return state.create(name, value)
  }
  await expect(state.commit({ create })).rejects.toThrow('receipt write failed')
  await expect(state.commit()).rejects.toThrow('unresolved')
})

test('rejects a mismatched track before any write', async () => {
  const state = play()
  await expect(state.commit({ codes: ['109'] })).rejects.toThrow('track')
  expect(state.events).toEqual([])
})

test('a previous attempt must have the same identity', async () => {
  for (const attempt of [
    { ...reservation, artifactSha256: digest, editId: 'previous-edit', versionCodes: [100, 109] },
    { editId: 'other' }
  ]) {
    const state = play()
    state.objects['android-commit-attempts/109/1.json'] = attempt
    state.objects['android-commit-attempts/109/1-not-committed.json'] = { reason: 'CHANGES_ALREADY_IN_REVIEW' }
    await expect(state.commit()).rejects.toThrow('unexpected identity')
  }
})

test('CLI writes a private receipt only after a known review conflict', async () => {
  const receipt = join(mkdtempSync(join(tmpdir(), 'receipt-')), 'receipt.json')
  const result = { edit_id: 'edit-1', committed: false, retryable_after_review: true, retry_marker: 'marker-1' }
  const args = ['--edit-id', 'edit-1', '--environment', 'ua', '--build-number', '109', '--bundle-sha256', digest,
    '--version-codes', '100,109']
  const code = await main(args, { env: { MOBILE_PLAY_WAIT_RECEIPT: receipt }, run: async () => result, log: () => {} })
  expect(code).toBe(75)
  expect(statSync(receipt).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(receipt, 'utf8')).marker).toBe('marker-1')
})
