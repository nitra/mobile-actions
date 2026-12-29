import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { config } from './mobile-config.mjs'
import { bundletool, resourceValue, verifyAab } from './verify-android-aab.mjs'

const urls = config.serverUrls
const ENTRY = 'base/assets/capacitor.config.json'

// A real archive made by the JDK's jar tool, so the zip reader meets an independent writer.
function createAab(url, extra = []) {
  const root = mkdtempSync(join(tmpdir(), 'aab-'))
  mkdirSync(join(root, 'base/assets'), { recursive: true })
  writeFileSync(join(root, ENTRY), JSON.stringify({ appId: config.appId, server: { url } }))
  const path = join(root, 'App.aab')
  execFileSync('jar', ['--create', '--no-manifest', '--file', path, '-C', root, ENTRY, ...extra], { stdio: 'pipe' })
  return path
}

function dumpWith({
  code = '109',
  firebase = config.firebase.androidAppId,
  project = config.gcpProject,
  icon = ' density: 160 - [FILE] res/drawable/ic_notify.png\n'
} = {}) {
  const outputs = [
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android" ' +
      `package="${config.appId}" android:versionCode="${code}" android:versionName="1.0.${code}"/>`,
    ` (default) - [STR] "${firebase}"\n`,
    ` (default) - [STR] "${project}"\n`,
    icon
  ]
  return () => outputs.shift()
}

test('bundletool does not inherit release tokens', () => {
  const names = ['MOBILE_PLAY_ACCESS_TOKEN', 'MOBILE_GCS_ACCESS_TOKEN', 'INFISICAL_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']
  for (const name of names) process.env[name] = 'secret'
  try {
    const run = (_java, _args, { env }) => {
      for (const name of names) expect(env[name]).toBeUndefined()
      return 'ok'
    }
    expect(bundletool('java', 'tool.jar', 'app.aab', ['manifest'], { run })).toBe('ok')
  } finally {
    for (const name of names) delete process.env[name]
  }
})

test('accepts matching dev and ua', () => {
  for (const [environment, url] of Object.entries(urls)) {
    verifyAab(createAab(url), environment, '109', 'bundletool.jar', { dump: dumpWith() })
  }
})

test('rejects mismatched metadata', () => {
  const cases = [
    [urls.ua, {}, '109'],
    [urls.dev, { firebase: 'other' }, '109'],
    [urls.dev, { project: 'other-project' }, '109'],
    [urls.dev, { code: '108' }, '109'],
    [urls.dev, {}, '0109'],
    [urls.dev, {}, '2100000001']
  ]
  for (const [url, overrides, number] of cases) {
    expect(() => verifyAab(createAab(url), 'dev', number, 'bundletool.jar', { dump: dumpWith(overrides) })).toThrow()
  }
})

test('rejects a shrunk runtime resource', () => {
  for (const icon of ['', "Package 'com.example.app':\n"]) {
    expect(() => verifyAab(createAab(urls.dev), 'dev', '109', 'bundletool.jar', { dump: dumpWith({ icon }) })).toThrow(
      'drawable/ic_notify'
    )
  }
})

test('checks the runtime resources listed in the config', () => {
  config.androidRuntimeResources = ['drawable/other']
  try {
    const dump = dumpWith({ icon: '' })
    expect(() => verifyAab(createAab(urls.dev), 'dev', '109', 'bundletool.jar', { dump })).toThrow('drawable/other')
  } finally {
    delete config.androidRuntimeResources
  }
})

test('rejects resource variants', () => {
  for (const output of ['', ' (en) - [STR] "x"\n', ' (default) - [STR] "x"\n (en) - [STR] "x"\n']) {
    expect(() => resourceValue(output)).toThrow()
  }
})

test('rejects an archive without exactly one Capacitor configuration', () => {
  const path = createAab(urls.dev)
  const bytes = readFileSync(path)
  // Rename the entry in both headers: the configuration is then missing.
  let at = bytes.indexOf(ENTRY)
  while (at >= 0) {
    bytes.write('X', at)
    at = bytes.indexOf(ENTRY, at + 1)
  }
  writeFileSync(path, bytes)
  expect(() => verifyAab(path, 'dev', '109', 'bundletool.jar', { dump: dumpWith() })).toThrow('exactly one')
})
