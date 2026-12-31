import { expect, test } from 'bun:test'
import { API } from './ios-store-floor.mjs'
import { config } from './mobile-config.mjs'
import { claimVersion, prepare } from './prepare-ios-version.mjs'

const sha = 'a'.repeat(40)
const digest = 'b'.repeat(64)
const listing = data => ({ data, links: { next: null } })
const distributed = (id, versionString) => ({ id, attributes: { platform: 'IOS', versionString, appVersionState: 'READY_FOR_DISTRIBUTION' } })

function apple() {
  const state = {
    items: [distributed('old', '1.0.2')], events: [], active: [],
    build: { id: 'build-1', attributes: { version: '10109', processingState: 'VALID', expired: false } },
    draftBuild: null
  }
  const fetch = async url => {
    const path = url.slice(API.length)
    if (path.startsWith('/v1/apps?')) return listing([{ id: 'app-1', attributes: { bundleId: config.appId } }])
    if (path.startsWith('/v1/apps/app-1/builds?')) return listing([state.build])
    if (path.startsWith('/v1/apps/app-1/appStoreVersions?')) return listing(state.items)
    if (path.startsWith('/v1/apps/app-1/reviewSubmissions?')) return listing(state.active)
    if (path === '/v1/appStoreVersions/draft-1/build') return { data: state.draftBuild }
    if (path.startsWith('/v1/appStoreVersions/draft-1/build?')) return { data: state.draftBuild }
    if (path.startsWith('/v1/appStoreVersions/draft-1/appStoreVersionLocalizations?')) return listing([{ id: 'loc', attributes: { locale: 'uk', whatsNew: 'approved' } }])
    if (path.startsWith('/v1/appStoreVersions/version-1/build?')) return { data: state.build }
    throw new Error(path)
  }
  const send = async (path, _token, body, method) => {
    if (path === '/v1/appStoreVersions/draft-1' && method === 'PATCH') {
      state.events.push('migrate')
      expect(body.data.relationships.build.data.id).toBe('build-1')
      Object.assign(state.items.find(item => item.id === 'draft-1').attributes, body.data.attributes)
      state.draftBuild = state.build
      return { data: { id: 'draft-1' } }
    }
    expect([path, method]).toEqual(['/v1/appStoreVersions', 'POST'])
    state.events.push('create')
    expect(body.data.attributes.releaseType).toBe('AFTER_APPROVAL')
    expect(body.data.relationships.build.data.id).toBe('build-1')
    const item = { id: 'version-1', attributes: { ...body.data.attributes, appVersionState: 'PREPARE_FOR_SUBMISSION' } }
    state.items.push(item)
    return { data: item }
  }
  state.prepare = () =>
    prepare(
      { number: '109', digest, sourceSha: sha, runId: 'run-1', token: 'apple-token', gcsToken: 'gcs-token' },
      { fetch, send, claim: async () => state.events.push('claim') }
    )
  return state
}

test('creates and rechecks the version, then reuses it', async () => {
  const state = apple()
  state.items.push(distributed('earlier', '1.0.77'), distributed('first', '1.0'))
  expect(await state.prepare()).toMatchObject({ version_id: 'version-1', already_existed: false, metadata_complete_verified: false })
  expect(state.events).toEqual(['claim', 'create'])
  expect((await state.prepare()).already_existed).toBe(true)
  expect(state.events).toEqual(['claim', 'create'])
})

test('migrates only the explicitly configured unbuilt draft and preserves its other attributes', async () => {
  config.apple.draftMigration = { id: 'draft-1', fromVersion: '1.0.3', releaseNotes: { uk: 'approved' } }
  try {
    const state = apple()
    state.items.push({ id: 'draft-1', attributes: { platform: 'IOS', versionString: '1.0.3', appVersionState: 'PREPARE_FOR_SUBMISSION', releaseType: 'AFTER_APPROVAL', copyright: 'kept' } })
    expect(await state.prepare()).toMatchObject({ version_id: 'draft-1', already_existed: true })
    expect(state.events).toEqual(['claim', 'migrate'])
    expect(state.items.at(-1).attributes.copyright).toBe('kept')
    expect((await state.prepare()).already_existed).toBe(true)
  } finally { delete config.apple.draftMigration }
})

test('does not alter a changed or already built draft', async () => {
  config.apple.draftMigration = { id: 'draft-1', fromVersion: '1.0.3', releaseNotes: { uk: 'approved' } }
  try {
    for (const [version, build] of [['1.0.4', null], ['1.0.3', { id: 'other' }]]) {
      const state = apple()
      state.items.push({ id: 'draft-1', attributes: { platform: 'IOS', versionString: version, appVersionState: 'PREPARE_FOR_SUBMISSION', releaseType: 'AFTER_APPROVAL' } })
      state.draftBuild = build
      await expect(state.prepare()).rejects.toThrow()
      expect(state.events).toEqual([])
    }
  } finally { delete config.apple.draftMigration }
})

test('rejects a pending review or an unprocessed build', async () => {
  const state = apple()
  state.active = [{ id: 'other', attributes: { platform: 'IOS', state: 'IN_REVIEW' } }]
  await expect(state.prepare()).rejects.toThrow('active Apple review')
  state.active = []
  state.build.attributes.processingState = 'PROCESSING'
  await expect(state.prepare()).rejects.toThrow('not processed')
  expect(state.events).toEqual([])
})

test('rejects a version regression and a mismatched existing release', async () => {
  for (const version of ['2.0.0', '1.1', '1.0.109', '1.0.200']) {
    const state = apple()
    state.items.push(distributed('higher', version))
    await expect(state.prepare()).rejects.toThrow()
    expect(state.events).toEqual([])
  }
  const manual = apple()
  manual.items.push({ id: 'version-1', attributes: { platform: 'IOS', versionString: '1.0.109', appVersionState: 'PREPARE_FOR_SUBMISSION', releaseType: 'MANUAL' } })
  await expect(manual.prepare()).rejects.toThrow('release settings')
  expect(manual.events).toEqual([])
})

test('the version marker needs the matching upload and is atomic', async () => {
  const expected = { platform: 'ios', environment: 'ua', sourceSha: sha, runId: 'run-1' }
  const objects = { 'ios/109.json': expected, 'ios-upload-attempts/109.json': { ...expected, artifactSha256: digest } }
  const storage = {
    get: async name => objects[name] ?? null,
    create: async (name, value) => {
      if (name in objects) throw new Error('exists')
      objects[name] = value
    }
  }
  const input = { number: '109', sourceSha: sha, runId: 'run-1', digest, appId: 'app-1', buildId: 'build-1', token: 'gcs' }
  await claimVersion(input, storage)
  expect(objects['ios-version-attempts/109.json'].buildId).toBe('build-1')
  await expect(claimVersion(input, storage)).rejects.toThrow('exists')
})
