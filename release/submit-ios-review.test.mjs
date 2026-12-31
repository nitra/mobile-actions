import { expect, test } from 'bun:test'
import { API } from './ios-store-floor.mjs'
import { config } from './mobile-config.mjs'
import { claimReview, releaseNotesMatch, submit } from './submit-ios-review.mjs'
import { updateNotes } from './set-ios-release-notes.mjs'

const sha = 'a'.repeat(40)
const digest = 'b'.repeat(64)
const listing = data => ({ data, links: { next: null } })

function apple() {
  const state = {
    active: [], items: [], notes: config.releaseNotes, calls: [], objects: {},
    version: {
      id: 'version-1',
      attributes: { platform: 'IOS', versionString: '1.0.109', releaseType: 'AFTER_APPROVAL', appVersionState: 'PREPARE_FOR_SUBMISSION' }
    }
  }
  state.fetch = async url => {
    const path = url.slice(API.length)
    if (path.startsWith('/v1/apps?')) return listing([{ id: 'app-1', attributes: { bundleId: config.appId } }])
    if (path.startsWith('/v1/apps/app-1/appStoreVersions?')) return listing([state.version])
    if (path.startsWith('/v1/appStoreVersions/version-1/build?')) {
      return { data: { id: 'build-1', attributes: { version: '10109', processingState: 'VALID', expired: false } } }
    }
    if (path.startsWith('/v1/appStoreVersions/version-1/appStoreVersionLocalizations?')) {
      return listing([{ id: 'loc-uk', attributes: { locale: 'uk', whatsNew: state.notes } }])
    }
    if (path.startsWith('/v1/apps/app-1/reviewSubmissions?')) return listing(state.active)
    if (path.startsWith('/v1/reviewSubmissions/sub-1/items?')) return listing(state.items)
    if (path === '/v1/reviewSubmissions/sub-1') return { data: state.active[0] }
    throw new Error(`Unexpected URL: ${path}`)
  }
  state.send = async (path, _token, body) => {
    state.calls.push([path, body])
    if (path === '/v1/reviewSubmissions') {
      state.active = [{ id: 'sub-1', attributes: { platform: 'IOS', state: 'READY_FOR_REVIEW' } }]
      return { data: state.active[0] }
    }
    if (path === '/v1/reviewSubmissionItems') {
      const version = { data: { type: 'appStoreVersions', id: 'version-1' } }
      state.items = [{ id: 'item-1', relationships: { appStoreVersion: version } }]
      return { data: state.items[0] }
    }
    state.active[0].attributes.state = 'WAITING_FOR_REVIEW'
    return { data: state.active[0] }
  }
  state.submit = (options = {}) =>
    submit(
      { number: '109', digest, sourceSha: sha, runId: 'run-1', token: 'apple-token', gcsToken: 'gcs-token' },
      {
        fetch: state.fetch,
        send: state.send,
        claim: async ({ number, appId, versionId, buildId }) => {
          state.calls.push(['claim'])
          state.objects[`ios-review-attempts/${number}.json`] = {
            platform: 'ios', environment: 'ua', sourceSha: sha, runId: 'run-1', artifactSha256: digest, appId, versionId, buildId
          }
        },
        get: async name => state.objects[name] ?? null,
        record: async (name, value) => (state.objects[name] = value),
        ...options
      }
    )
  state.paths = () => state.calls.map(([path]) => path)
  return state
}

const SUBMIT = '/v1/reviewSubmissions/sub-1'

test('creates a single-item submission and verifies the review state', async () => {
  const state = apple()
  expect(await state.submit()).toEqual({ submission_id: 'sub-1', already_submitted: false, published: false })
  expect(state.paths()).toEqual(['claim', '/v1/reviewSubmissions', '/v1/reviewSubmissionItems', SUBMIT])
  expect(state.calls.at(-1)[1].data.attributes.submitted).toBe(true)
  expect((await state.submit()).already_submitted).toBe(true)
  expect(state.calls).toHaveLength(4)
})

test('leaves another active submission untouched', async () => {
  const state = apple()
  state.active = [{ id: 'sub-1', attributes: { platform: 'IOS', state: 'READY_FOR_REVIEW' } }]
  await expect(state.submit()).rejects.toThrow('Existing active')
  expect(state.calls).toEqual([])
})

test('resumes only the exact recorded draft', async () => {
  const state = apple()
  const blocked = async (path, ...rest) => {
    if (path === '/v1/reviewSubmissionItems') throw new Error('metadata required')
    return state.send(path, ...rest)
  }
  await expect(state.submit({ send: blocked })).rejects.toThrow('metadata required')
  state.calls.length = 0
  const marker = state.objects['ios-review-submissions/109.json']
  marker.submissionId = 'another-draft'
  await expect(state.submit()).rejects.toThrow('Existing active')
  expect(state.calls).toEqual([])
  marker.submissionId = 'sub-1'
  expect((await state.submit()).already_submitted).toBe(false)
  expect(state.paths()).toEqual(['/v1/reviewSubmissionItems', SUBMIT])
})

test('does not submit a submission with anything else in it', async () => {
  for (const spoil of [
    state => state.items.push({ id: 'unrelated-item' }),
    state => (state.items[0].relationships.appEvent = { data: { type: 'appEvents', id: 'event-1' } })
  ]) {
    const state = apple()
    const send = async (path, ...rest) => {
      const result = await state.send(path, ...rest)
      if (path === '/v1/reviewSubmissionItems') spoil(state)
      return result
    }
    await expect(state.submit({ send })).rejects.toThrow('contents changed')
    expect(state.paths()).not.toContain(SUBMIT)
  }
})

test('rejects unapproved notes or a wrong release type before any change', async () => {
  const notes = apple()
  notes.notes = 'old text'
  await expect(notes.submit()).rejects.toThrow('release notes')
  const manual = apple()
  manual.version.attributes.releaseType = 'MANUAL'
  await expect(manual.submit()).rejects.toThrow('release settings')
  expect([...notes.calls, ...manual.calls]).toEqual([])
})

test('preserves the approved notes for the explicitly configured migrated draft', async () => {
  config.apple.draftMigration = { id: 'version-1', releaseNotes: { uk: 'old approved text' } }
  try {
    const state = apple()
    state.notes = 'old approved text'
    expect(await updateNotes('109', 'apple-token', { fetch: state.fetch, send: state.send })).toMatchObject({ release_notes_verified: true })
    expect(state.calls).toEqual([])
    expect((await state.submit()).already_submitted).toBe(false)
    const changed = apple()
    changed.notes = 'changed'
    await expect(updateNotes('109', 'apple-token', { fetch: changed.fetch, send: changed.send })).rejects.toThrow('notes changed')
    expect(changed.calls).toEqual([])
    expect(releaseNotesMatch('version-1', new Map([['loc', { locale: 'en', whatsNew: 'old approved text' }]]))).toBe(false)
  } finally { delete config.apple.draftMigration }
})

test('the review claim needs the matching upload and is atomic', async () => {
  const expected = { platform: 'ios', environment: 'ua', sourceSha: sha, runId: 'run-1' }
  const objects = { 'ios/109.json': expected, 'ios-upload-attempts/109.json': { ...expected, artifactSha256: digest } }
  const storage = {
    get: async name => objects[name] ?? null,
    create: async (name, value) => {
      if (name in objects) throw new Error('exists')
      objects[name] = value
    }
  }
  const input = { number: '109', sourceSha: sha, runId: 'run-1', digest, appId: 'app-1', versionId: 'version-1', buildId: 'build-1', token: 'gcs' }
  await claimReview(input, storage)
  expect(objects['ios-review-attempts/109.json'].buildId).toBe('build-1')
  await expect(claimReview(input, storage)).rejects.toThrow('exists')
})
