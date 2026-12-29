import { expect, test } from 'bun:test'
import { record } from './record-ios-delivery.mjs'

const sha = 'a'.repeat(40)
const digest = 'b'.repeat(64)

function delivery(environment = 'dev') {
  const owner = { platform: 'ios', environment, sourceSha: sha, runId: 'run-1' }
  const upload = { ...owner, artifactSha256: digest }
  const state = {
    upload,
    objects: { 'ios/109.json': owner, 'ios-upload-attempts/109.json': upload, 'ios-upload-complete/109.json': upload },
    state: { app_id: 'app-1', build_id: 'build-1', available_to_group: true }
  }
  state.record = () =>
    record(
      { number: '109', environment, digest, sourceSha: sha, runId: 'run-1', token: 'apple', gcsToken: 'gcs' },
      {
        get: async name => state.objects[name] ?? null,
        create: async (name, value) => {
          expect(state.objects[name]).toBeUndefined()
          state.objects[name] = value
        },
        inspect: async () => state.state
      }
    )
  return state
}

test('records only confirmed TestFlight availability and is idempotent', async () => {
  const state = delivery()
  state.state.available_to_group = false
  await expect(state.record()).rejects.toThrow('availability')
  state.state.available_to_group = true
  expect((await state.record()).already_recorded).toBe(false)
  expect((await state.record()).already_recorded).toBe(true)
})

test('rejects a missing upload receipt', async () => {
  const state = delivery()
  delete state.objects['ios-upload-complete/109.json']
  await expect(state.record()).rejects.toThrow('provenance')
})

test('production needs the matching review marker and submitted version', async () => {
  const state = delivery('ua')
  state.objects['ios-review-attempts/109.json'] = { ...state.upload, appId: 'app-1', versionId: 'version-1', buildId: 'build-1' }
  state.state.app_store_version = { id: 'version-1', releaseType: 'AFTER_APPROVAL', appVersionState: 'WAITING_FOR_REVIEW' }
  expect((await state.record()).already_recorded).toBe(false)
  delete state.objects['ios-delivery-complete/109.json']
  state.objects['ios-review-attempts/109.json'].buildId = 'other'
  await expect(state.record()).rejects.toThrow('submission or provenance')
})
