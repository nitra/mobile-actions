import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { acquireLock, lockedRun, releaseLock, verifiedReviewWait } from './with-play-lock.mjs'
import { config } from './mobile-config.mjs'

const owner = { environment: 'ua', sourceSha: 'a'.repeat(40), runId: 'run-1' }
const marker = 'android-commit-attempts/109/1'
const receipt = JSON.stringify({ marker, editId: 'edit-1', number: '109', artifactSha256: 'b'.repeat(64) })

function harness(status, extra = {}) {
  const calls = []
  return {
    calls,
    options: {
      acquire: async () => (calls.push('acquire'), '123'),
      release: async (_token, generation) => (expect(generation).toBe('123'), calls.push('release')),
      run: (command, args, { env }) => {
        calls.push('run')
        expect([command, args]).toEqual(['release-command', []])
        expect(env.MOBILE_PLAY_LOCK_ACCESS_TOKEN).toBeUndefined()
        expect(env.MOBILE_PLAY_LOCK_GENERATION).toBe('123')
        if (status === 75) writeFileSync(env.MOBILE_PLAY_WAIT_RECEIPT, receipt)
        return { status }
      },
      env: { MOBILE_PLAY_LOCK_ACCESS_TOKEN: 'lock-token', MOBILE_GCS_ACCESS_TOKEN: 'gcs-token' },
      ...extra
    }
  }
}

test('cloud requests use atomic creation and generation-checked deletion', async () => {
  const requests = []
  const fetchFn = async (url, options) => {
    requests.push([options.method, url, options.redirect])
    if (options.method === 'DELETE') return new Response(null, { status: 204 })
    return Response.json({ name: `${config.appId}.json`, generation: '123' })
  }
  await releaseLock('lock-token', await acquireLock('lock-token', owner, { fetchFn }), { fetchFn })
  expect(requests[0][0]).toBe('POST')
  expect(requests[0][1]).toContain('ifGenerationMatch=0')
  expect(requests[1][0]).toBe('DELETE')
  expect(requests[1][1]).toContain('ifGenerationMatch=123')
  expect(requests.map(request => request[2])).toEqual(['manual', 'manual'])
})

test('an existing lock or a lost response is never treated as acquired', async () => {
  const taken = async () => new Response('', { status: 412 })
  await expect(acquireLock('lock-token', owner, { fetchFn: taken })).rejects.toThrow('already exists')
  const lost = async () => {
    throw new Error('timeout')
  }
  await expect(acquireLock('lock-token', owner, { fetchFn: lost })).rejects.toThrow('uncertain')
})

test('runs and releases only after success', async () => {
  const { calls, options } = harness(0)
  expect(await lockedRun(['release-command'], 'lock-token', owner, options)).toBe(0)
  expect(calls).toEqual(['acquire', 'run', 'release'])
})

test('a review wait releases the lock only with matching durable records', async () => {
  const attempt = {
    platform: 'android', ...owner, artifactSha256: 'b'.repeat(64), editId: 'edit-1', versionCodes: [100, 109]
  }
  const objects = { [`${marker}.json`]: attempt, [`${marker}-not-committed.json`]: { reason: 'CHANGES_ALREADY_IN_REVIEW' } }
  const get = async (name, token) => (expect(token).toBe('gcs-token'), objects[name] ?? null)
  const { calls, options } = harness(75, {
    verifyWait: (path, lockOwner, token) => verifiedReviewWait(path, lockOwner, token, { get })
  })
  expect(await lockedRun(['release-command'], 'lock-token', owner, options)).toBe(75)
  expect(calls).toEqual(['acquire', 'run', 'release'])
})

test('a review wait without the non-commit record retains the lock', async () => {
  const { calls, options } = harness(75, {
    verifyWait: (path, lockOwner, token) => verifiedReviewWait(path, lockOwner, token, { get: async () => null })
  })
  await expect(lockedRun(['release-command'], 'lock-token', owner, options)).rejects.toThrow('lock retained')
  expect(calls).toEqual(['acquire', 'run'])
})

test('a failed or killed release retains the lock', async () => {
  for (const status of [1, null]) {
    const { calls, options } = harness(status)
    await expect(lockedRun(['release-command'], 'lock-token', owner, options)).rejects.toThrow('lock retained')
    expect(calls).toEqual(['acquire', 'run'])
  }
})

test('an uncertain acquire or invalid input never runs the child', async () => {
  const uncertain = harness(0, {
    acquire: async () => {
      throw new Error('timeout')
    }
  })
  await expect(lockedRun(['release-command'], 'lock-token', owner, uncertain.options)).rejects.toThrow('timeout')
  const invalid = harness(0)
  await expect(lockedRun(['release-command'], 'bad\ntoken', owner, invalid.options)).rejects.toThrow('Invalid')
  expect([...uncertain.calls, ...invalid.calls]).toEqual([])
})
