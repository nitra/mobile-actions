import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const path = relative => fileURLToPath(new URL(relative, import.meta.url))

// The config is read on import, so the shared layout needs its own process.
function shared(code, config = path('../tests/mobile.shared.json')) {
  const script = `process.chdir(${JSON.stringify(path('.'))});${code}`
  return spawnSync('node', ['--input-type=module', '-e', script], {
    cwd: path('.'),
    env: { PATH: process.env.PATH, MOBILE_CONFIG: config },
    encoding: 'utf8'
  })
}

const output = code => {
  const result = shared(code)
  expect(result.stderr).toBe('')
  return JSON.parse(result.stdout)
}

test('records and locks are scoped by app and platform', () => {
  expect(
    output(`
      const c = await import('./mobile-config.mjs')
      console.log(JSON.stringify([c.buckets.reservations, c.recordName('android/109.json'),
        c.recordName('android-commit-attempts/109/1.json'), c.recordName('ios-upload-attempts/109.json'),
        c.lockName('android'), c.lockName('ios')]))`)
  ).toEqual([
    'example-shared-release',
    'apps/example/android/records/reservations/109.json',
    'apps/example/android/records/commit-attempts/109/1.json',
    'apps/example/ios/records/upload-attempts/109.json',
    'apps/example/android/locks/com.example.app.json',
    'apps/example/ios/locks/com.example.app.json'
  ])
})

test('claim, markers, scan and the Play lock use the scoped paths', () => {
  const urls = output(`
    const { claimUpload, gcsGet, gcsCreate } = await import('./gcs.mjs')
    const { acquireLock } = await import('./with-play-lock.mjs')
    const { listObjects } = await import('./scan-play-retries.mjs')
    const urls = [], names = []
    const owner = { platform: 'android', environment: 'dev', sourceSha: 'a'.repeat(40), runId: 'run-1' }
    await claimUpload({ number: '109', ...owner, digest: 'b'.repeat(64), token: 't' }, {
      request: async (url, _token, { body } = {}) => {
        urls.push(url)
        return body ? { name: new URL(url).searchParams.get('name'), generation: '1' } : owner
      }
    })
    globalThis.fetch = async url => {
      urls.push(String(url))
      const name = new URL(url).searchParams.get('name')
      return Response.json({ name, generation: '1', items: [{ name: 'apps/example/android/records/commit-attempts/109/1.json' }] })
    }
    await gcsGet('android/109.json', 't')
    await gcsCreate('android-commit-attempts/109/1.json', {}, 't')
    await acquireLock('t', {})
    for await (const name of listObjects('t')) names.push(name)
    console.log(JSON.stringify({ urls: urls.map(url => decodeURIComponent(url)), names }))`)
  const records = 'apps/example/android/records'
  for (const [index, part] of [
    `${records}/reservations/109.json`,
    `name=${records}/upload-attempts/109.json`,
    `${records}/reservations/109.json`,
    `name=${records}/commit-attempts/109/1.json`,
    'name=apps/example/android/locks/com.example.app.json',
    `prefix=${records}/commit-attempts/`
  ].entries()) {
    expect(urls.urls[index]).toContain(part)
  }
  expect(urls.names).toEqual(['android-commit-attempts/109/1.json'])
})

test('the iOS lock uses its own scope in the shared bucket', () => {
  expect(
    output(`
      const { acquireIosLock } = await import('./with-ios-lock.mjs')
      const urls = []
      await acquireIosLock('t', {}, { fetchFn: async url => {
        urls.push(decodeURIComponent(url))
        return Response.json({ name: 'apps/example/ios/locks/com.example.app.json', generation: '1' })
      } })
      console.log(JSON.stringify(urls))`)[0]
  ).toContain('/b/example-shared-release/o?uploadType=media&name=apps/example/ios/locks/com.example.app.json')
})

test('a broken sharedStorage setting stops the script', () => {
  const directory = path('../tests')
  const result = spawnSync(
    'node',
    ['--input-type=module', '-e', `
      import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
      import { tmpdir } from 'node:os'
      const data = JSON.parse(readFileSync(${JSON.stringify(`${directory}/mobile.shared.json`)}, 'utf8'))
      data.sharedStorage.app = '../other'
      const file = mkdtempSync(tmpdir() + '/cfg-') + '/mobile.json'
      writeFileSync(file, JSON.stringify(data))
      process.env.MOBILE_CONFIG = file
      await import(${JSON.stringify(path('./mobile-config.mjs'))})`],
    { env: { PATH: process.env.PATH }, encoding: 'utf8' }
  )
  expect(result.status).not.toBe(0)
  expect(result.stderr).toContain('Invalid shared storage configuration')
})
