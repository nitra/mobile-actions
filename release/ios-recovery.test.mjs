import { expect, test } from 'bun:test'
import { resumePending } from './auto-resume-ios.mjs'
import { scan } from './scan-ios-deliveries.mjs'

const owner = { platform: 'ios', environment: 'ua', sourceSha: 'a'.repeat(40), runId: '12-1' }
const uploaded = { ...owner, artifactSha256: 'b'.repeat(64) }
const item = { number: '102', environment: 'ua', sourceSha: 'a'.repeat(40), runId: '12-1', sha256: 'b'.repeat(64) }

const scanOf = objects =>
  scan('token', {
    listing: () => ['ios-upload-attempts/102.json'],
    get: async name => objects[name] ?? null
  })

test('only a confirmed upload without delivery is pending', async () => {
  const objects = { 'ios/102.json': owner, 'ios-upload-attempts/102.json': uploaded, 'ios-upload-complete/102.json': uploaded }
  expect(await scanOf(objects)).toEqual({ pending: [item], unresolved: [] })
  objects['ios-delivery-complete/102.json'] = uploaded
  expect(await scanOf(objects)).toEqual({ pending: [], unresolved: [] })
  delete objects['ios-upload-complete/102.json']
  expect(await scanOf(objects)).toEqual({ pending: [], unresolved: ['102'] })
  objects['ios-upload-complete/102.json'] = uploaded
  objects['ios-delivery-complete/102.json'] = {}
  expect((await scanOf(objects)).unresolved).toEqual(['102'])
})

test('resumes under the lock with the original identity and never uploads', async () => {
  const calls = []
  const run = (_node, args, { env }) => (calls.push([args, env]), { status: 0, stdout: '{"status":"READY"}' })
  await resumePending({ MOBILE_GCS_ACCESS_TOKEN: 'token' }, { scan: async () => ({ pending: [item], unresolved: [] }), run })
  expect(calls[0][0].slice(-2)).toEqual(['processing', '10102'])
  expect(calls[1][0][0]).toEndWith('with-ios-lock.mjs')
  expect(calls[1][1]).toMatchObject({ MOBILE_SOURCE_SHA: owner.sourceSha, MOBILE_RUN_ID: owner.runId })
  expect(calls.flatMap(([args]) => args).some(arg => arg.includes('upload'))).toBe(false)
})

test('waiting and unresolved uploads never mutate', async () => {
  const calls = []
  const run = (_node, args) => (calls.push(args), { status: 0, stdout: '{"status":"WAITING"}' })
  await resumePending({}, { scan: async () => ({ pending: [item], unresolved: [] }), run })
  expect(calls).toHaveLength(1)
  await expect(resumePending({}, { scan: async () => ({ pending: [item], unresolved: ['103'] }), run })).rejects.toThrow()
  expect(calls).toHaveLength(1)
})
