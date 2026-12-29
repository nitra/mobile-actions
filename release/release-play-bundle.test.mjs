import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { release } from './release-play-bundle.mjs'

const root = mkdtempSync(join(tmpdir(), 'release-'))
const [aab, tool, cert] = ['app.aab', 'bundletool.jar', 'upload.pem'].map(name => {
  writeFileSync(join(root, name), 'fake')
  return join(root, name)
})
const digest = 'b'.repeat(64)
const committed = { edit_id: 'edit-1', committed: true, review_or_publication_verified: false }

afterAll(() => rmSync(root, { recursive: true, force: true }))

function run({ lockGeneration = '123', observed = [100, 108], commitResult = committed } = {}) {
  const events = []
  const step = (name, result) => async () => (events.push(name), result)
  const promise = release(
    {
      aab, number: '109', environment: 'ua', tool, cert, fingerprint: 'c'.repeat(64), playToken: 'play-token',
      sourceSha: 'a'.repeat(40), runId: 'run-1', gcsToken: 'gcs-token', tempRoot: root, lockGeneration
    },
    {
      verifyMetadata: step('metadata'),
      verifyCertificate: step('signature'),
      create: step('create', 'edit-1'),
      inspect: step('inspect', { current_version_codes: observed }),
      upload: step('upload', { sha256: digest }),
      record: async (name, value) => {
        events.push('record')
        expect(name).toBe('android-upload-complete/109.json')
        expect(value).toEqual({
          platform: 'android', environment: 'ua', sourceSha: 'a'.repeat(40), runId: 'run-1', artifactSha256: digest,
          editId: 'edit-1'
        })
      },
      assign: step('assign', { track: 'production', version_codes: [100, 109] }),
      commit: async input => {
        events.push('commit')
        expect(input).toMatchObject({ editId: 'edit-1', digest, codes: ['100', '109'] })
        return commitResult
      }
    }
  )
  return { events, promise }
}

test('runs verified steps in order without claiming publication', async () => {
  const { events, promise } = run()
  const result = await promise
  expect(events).toEqual(['metadata', 'signature', 'create', 'inspect', 'upload', 'record', 'assign', 'commit'])
  expect(result.commit).toEqual(committed)
  expect(result.track).toBe('production')
})

test('a missing lock or an old version stops before upload', async () => {
  const unlocked = run({ lockGeneration: '' })
  await expect(unlocked.promise).rejects.toThrow('missing lock')
  expect(unlocked.events).toEqual([])
  const old = run({ observed: [100, 109] })
  await expect(old.promise).rejects.toThrow('not newer')
  expect(old.events).toEqual(['metadata', 'signature', 'create', 'inspect'])
})

test('a known review conflict is passed on for a safe lock release', async () => {
  const conflict = { edit_id: 'edit-1', committed: false, retryable_after_review: true, retry_marker: 'marker-1' }
  const result = await run({ commitResult: conflict }).promise
  expect(result.commit.retryable_after_review).toBe(true)
  expect(result.sha256).toBe(digest)
})
