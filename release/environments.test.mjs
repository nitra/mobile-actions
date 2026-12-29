import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from './mobile-config.mjs'

const path = relative => fileURLToPath(new URL(relative, import.meta.url))
const FINGERPRINT = 'ab'.repeat(32)

// The config is read on import, so each environment needs its own process.
function run(environment, code, extra = {}) {
  return spawnSync('node', ['--input-type=module', '-e', code], {
    cwd: path('.'),
    env: { PATH: process.env.PATH, MOBILE_CONFIG: path('../tests/mobile.two-apps.json'), MOBILE_ENV: environment, ...extra },
    encoding: 'utf8'
  })
}

function output(environment, code, extra) {
  const result = run(environment, code, extra)
  expect(result.stderr).toBe('')
  return JSON.parse(result.stdout.trim().split('\n').at(-1))
}

test('an environment overrides shared settings without dropping them', () => {
  const raw = { apple: { teamId: 'T' }, environments: { dev: { appId: 'a.dev', apple: { scheme: 'Dev' } } } }
  expect(resolveConfig(raw, { MOBILE_ENV: 'dev' })).toEqual({ appId: 'a.dev', apple: { teamId: 'T', scheme: 'Dev' } })
})

test('never guesses which application to address', () => {
  const raw = { environments: { dev: {}, ua: {} } }
  for (const MOBILE_ENV of [undefined, '', 'prod', 'toString']) {
    expect(() => resolveConfig(raw, { MOBILE_ENV })).toThrow('MOBILE_ENV')
  }
  expect(run('', `await import('./mobile-config.mjs')`).status).not.toBe(0)
})

test('takes the certificate fingerprint from the caller only when the file does not pin it', () => {
  const environment = { IOS_CERTIFICATE_SHA256: FINGERPRINT.toUpperCase().match(/../g).join(':') }
  expect(resolveConfig({ apple: {} }, environment).apple.certificateSha256).toBe(FINGERPRINT)
  expect(resolveConfig({ apple: { certificateSha256: 'pinned' } }, environment).apple.certificateSha256).toBe('pinned')
  expect(resolveConfig({ apple: {} }, { IOS_CERTIFICATE_SHA256: 'garbage' }).apple.certificateSha256).toBeUndefined()
})

test('each environment addresses its own application, version line and lock', () => {
  const code = `
    const c = await import('./mobile-config.mjs')
    const play = await import('./inspect-play-edit.mjs')
    const apple = await import('./ios-store-floor.mjs')
    console.log(JSON.stringify([c.versionName('1001'), c.lockName('android'), play.ROOT.split('/').at(-2), apple.BUNDLE_ID]))`
  for (const [environment, appId] of [['dev', 'com.example.app.dev'], ['ua', 'com.example.app']]) {
    expect(output(environment, code)).toEqual(['2.1.1001', `apps/example/android/locks/${appId}.json`, appId, appId])
  }
})

test('build numbers start at the floor and older formats are ignored', () => {
  expect(
    output('dev', `
      const { numberFromBuild, nextFloor } = await import('./ios-store-floor.mjs')
      const fetch = async url => ({ links: {}, data: url.includes('filter') ? [{ id: 'app', attributes: { bundleId: 'com.example.app.dev' } }]
        : [{ attributes: { version: '1290', cfBundleVersion: '105' } }] })
      console.log(JSON.stringify([numberFromBuild('1290'), numberFromBuild('90'), numberFromBuild('101001'), await nextFloor('token', fetch)]))`)
  ).toEqual([0, 0, 1001, 1001])
  expect(run('dev', `(await import('./ios-store-floor.mjs')).numberFromBuild('1291')`).status).not.toBe(0)
})

test('Android build runs the flavour task with the signing init script', () => {
  const directory = mkdtempSync(join(tmpdir(), 'android-'))
  try {
    const [args, appId] = output('ua', `
      const { signedBuild } = await import('./build-android-signed.mjs')
      signedBuild({ keystore_base64: 'aGVsbG8=', store_password: 'p', key_alias: 'a', key_password: 'k' }, ${JSON.stringify(directory)},
        { run: (file, args, { env }) => console.log(JSON.stringify([args, env.MOBILE_APP_ID])) })`)
    expect(args).toEqual(['--no-daemon', '--init-script', path('./ci/signing.gradle'), ':app:bundleUa'])
    expect(appId).toBe('com.example.app')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('iOS build archives the workspace of the environment and checks the pinned fingerprint', () => {
  const result = output('dev', `
    import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
    import { tmpdir } from 'node:os'
    import { join } from 'node:path'
    const { buildIpa } = await import('./build-ios-signed.mjs')
    const { buildPlist, parsePlist } = await import('./plist.mjs')
    const { NAMES } = await import('./verify-ios-signing-inputs.mjs')
    const root = mkdtempSync(join(tmpdir(), 'ios-'))
    const project = join(root, 'project.pbxproj')
    writeFileSync(project, 'original')
    const seen = {}
    const run = (command, args, { input }) => {
      let stdout = ''
      if (input?.startsWith("'find-identity'")) stdout = '1) ${'C'.repeat(40)} "Any"'
      if (command === '/usr/bin/plutil') stdout = buildPlist({ objects: {
        target: { isa: 'PBXNativeTarget', name: 'App', buildConfigurationList: 'list' },
        list: { buildConfigurations: ['dev'] },
        dev: { name: 'ReleaseDev', buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: 'com.example.app.dev', OTHER_LDFLAGS: ['-ObjC', '-ld64'] } } } })
      if (args.includes('archive')) {
        seen.archive = args.map(value => value.startsWith(root) || value.includes('.xcarchive') ? '<tmp>' : value)
        seen.settings = parsePlist(readFileSync(project)).objects.dev.buildSettings
      }
      if (args.includes('-exportArchive')) {
        const target = args[args.indexOf('-exportPath') + 1]
        mkdirSync(target)
        writeFileSync(join(target, 'App.ipa'), 'ipa')
      }
      return { stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) }
    }
    const values = { [NAMES[0]]: 'cDEy', [NAMES[1]]: 'abcdefgh1234', [NAMES[2]]: 'cHJvZmlsZQ==' }
    buildIpa(values, 'dev', '1001', root, root, { run, check: () => 'uuid', projectFile: project,
      verifyMetadata: () => {}, verifySignature: (_ipa, fingerprint) => { seen.fingerprint = fingerprint } })
    rmSync(root, { recursive: true, force: true })
    console.log(JSON.stringify(seen))`, { IOS_CERTIFICATE_SHA256: FINGERPRINT })
  expect(result.archive).toEqual(['-workspace', 'app/ios/App/App.xcworkspace', '-scheme', 'AppDev', '-configuration', 'ReleaseDev',
    '-destination', 'generic/platform=iOS', '-archivePath', '<tmp>', 'CI_BUILD_NUMBER=1001', 'CURRENT_PROJECT_VERSION=10', 'archive'])
  expect(result.settings.CODE_SIGN_IDENTITY).toBe('Apple Distribution')
  expect(result.settings.OTHER_LDFLAGS).toEqual(['-ObjC'])
  expect(result.fingerprint).toBe(FINGERPRINT)
})
