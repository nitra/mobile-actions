import { expect, test } from 'bun:test'
import { buckets, config } from './mobile-config.mjs'
import { requireIosLock } from './submit-ios-review.mjs'
import { acquireIosLock, lockedRun, releaseIosLock } from './with-ios-lock.mjs'

const owner = { environment: 'ua', sourceSha: 'a'.repeat(40), runId: 'run-1' }

function harness(status) {
  const calls = []
  return {
    calls,
    options: {
      acquire: async () => (calls.push('acquire'), '456'),
      release: async (_token, generation) => (expect(generation).toBe('456'), calls.push('release')),
      run: (command, _args, { env }) => {
        calls.push('run')
        expect(command).toBe('publish')
        expect(env.MOBILE_IOS_LOCK_ACCESS_TOKEN).toBeUndefined()
        expect(env.MOBILE_IOS_LOCK_GENERATION).toBe('456')
        return { status }
      },
      env: { MOBILE_IOS_LOCK_ACCESS_TOKEN: 'lock-token' }
    }
  }
}

test('releases only after success', async () => {
  const ok = harness(0)
  await lockedRun(['publish'], 'lock-token', owner, ok.options)
  expect(ok.calls).toEqual(['acquire', 'run', 'release'])
  for (const status of [1, null]) {
    const failed = harness(status)
    await expect(lockedRun(['publish'], 'lock-token', owner, { ...failed.options, run: () => ({ status, signal: 'SIGKILL' }) }))
      .rejects.toThrow('lock retained')
    expect(failed.calls).toEqual(['acquire'])
  }
})

test('dev cannot take the production lock', async () => {
  const { calls, options } = harness(0)
  await expect(lockedRun(['publish'], 'lock-token', { ...owner, environment: 'dev' }, options)).rejects.toThrow('Invalid')
  expect(calls).toEqual([])
})

test('release commands require a valid lock generation', () => {
  requireIosLock({ MOBILE_IOS_LOCK_GENERATION: '456' })
  for (const value of [undefined, '', '0', '../123', '1\n']) {
    expect(() => requireIosLock({ MOBILE_IOS_LOCK_GENERATION: value })).toThrow('Missing iOS production lock')
  }
})

test('cloud requests use the iOS bucket and generation preconditions', async () => {
  const urls = []
  const fetchFn = async (url, { method }) => {
    urls.push(url)
    if (method === 'DELETE') return new Response(null, { status: 204 })
    return Response.json({ name: `${config.appId}.json`, generation: '456' })
  }
  await releaseIosLock('t', await acquireIosLock('t', owner, { fetchFn }), { fetchFn })
  expect(urls.every(url => url.includes(`/b/${buckets.iosLocks}/o`))).toBe(true)
  expect(urls[0]).toContain('ifGenerationMatch=0')
  expect(urls[1]).toContain('ifGenerationMatch=456')
})
