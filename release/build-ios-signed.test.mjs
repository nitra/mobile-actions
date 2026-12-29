import { afterEach, beforeEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildIpa, configureAppSigning, shellWords } from './build-ios-signed.mjs'
import { config } from './mobile-config.mjs'
import { buildPlist, parsePlist } from './plist.mjs'
import { NAMES } from './verify-ios-signing-inputs.mjs'

const UUID = '12345678-1234-1234-1234-123456789ABC'
const LOGIN = '/Users/runner/Library/Keychains/login.keychain-db'
const values = {
  [NAMES[0]]: Buffer.from('p12').toString('base64'),
  [NAMES[1]]: 'abcdefgh1234',
  [NAMES[2]]: Buffer.from('profile').toString('base64')
}
const parsedProject = () => ({
  objects: {
    target: { isa: 'PBXNativeTarget', name: 'App', buildConfigurationList: 'list' },
    list: { buildConfigurations: ['ua'] },
    ua: { name: config.apple.scheme, buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: config.appId } },
    package: { isa: 'PBXNativeTarget', name: 'Package', buildSettings: {} }
  }
})

let root, home, profile, project, searchList, commands

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'build-'))
  home = join(root, 'home')
  mkdirSync(home)
  profile = join(home, 'Library/Developer/Xcode/UserData/Provisioning Profiles', `${UUID}.mobileprovision`)
  project = join(root, 'project.pbxproj')
  writeFileSync(project, 'original-project')
  searchList = [LOGIN]
  commands = []
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function run(command, args, { input, env }) {
  commands.push([command, args, input])
  expect(env.INFISICAL_TOKEN).toBeUndefined()
  expect(args.join(' ')).not.toContain('abcdefgh1234')
  let stdout = ''
  if (command === '/usr/bin/security') {
    const words = shellWords(input)
    if (words[0] === 'list-keychains') {
      if (words.includes('-s')) searchList = words.slice(words.indexOf('-s') + 1)
      stdout = searchList.map(path => `    "${path}"`).join('\n')
    }
    if (words[0] === 'find-identity') stdout = `1) ${config.apple.certificateSha1} "Example"`
  }
  if (command === '/usr/bin/plutil') stdout = buildPlist(parsedProject())
  if (command === 'xcodebuild' && args.includes('archive')) {
    const data = parsePlist(readFileSync(project))
    expect(data.objects.ua.buildSettings.PROVISIONING_PROFILE_SPECIFIER).toBe(UUID)
    expect(data.objects.package.buildSettings).toEqual({})
  }
  if (command === 'xcodebuild' && args.includes('-exportArchive')) {
    const target = args[args.indexOf('-exportPath') + 1]
    mkdirSync(target)
    writeFileSync(join(target, 'App.ipa'), 'verified-ipa')
  }
  return { stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) }
}

function build(options = {}) {
  process.env.INFISICAL_TOKEN = 'not-for-child'
  try {
    return buildIpa(values, 'ua', '109', root, home, {
      run, check: () => UUID, verifyMetadata: () => {}, verifySignature: () => {}, projectFile: project, ...options
    })
  } finally {
    delete process.env.INFISICAL_TOKEN
  }
}

function expectCleanedUp() {
  expect(existsSync(profile)).toBe(false)
  expect(readFileSync(project, 'utf8')).toBe('original-project')
  expect(readdirSync(root).filter(name => name.startsWith('mobile-ios-build-'))).toEqual([])
}

const deletedKeychain = () => commands.some(([, , input]) => input?.startsWith("'delete-keychain'"))

test('selects the signing configuration independently of the scheme', () => {
  const data = parsedProject()
  data.objects.list.buildConfigurations = ['ua', 'debug']
  data.objects.ua.name = 'Release'
  data.objects.debug = { name: 'Debug', buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: 'cloud.example.app' } }
  config.apple.configuration = 'Release'
  try {
    configureAppSigning(data, UUID)
  } finally {
    delete config.apple.configuration
  }
  expect(data.objects.ua.buildSettings.PROVISIONING_PROFILE_SPECIFIER).toBe(UUID)
  expect(data.objects.debug.buildSettings.PROVISIONING_PROFILE_SPECIFIER).toBeUndefined()
})

test('verifies before publishing and removes the profile and keychain', () => {
  const verified = []
  const output = build({ verifyMetadata: () => verified.push('metadata'), verifySignature: () => verified.push('signature') })
  expect(readFileSync(output, 'utf8')).toBe('verified-ipa')
  expect(statSync(output).mode & 0o777).toBe(0o600)
  expect(verified).toEqual(['metadata', 'signature'])
  expect(searchList).toEqual([LOGIN])
  expectCleanedUp()
  const inputs = commands.map(([, , input]) => String(input))
  const timeout = inputs.findIndex(line => line.startsWith("'set-keychain-settings' '-l' '-u' '-t' '7200'"))
  expect(timeout).toBeGreaterThan(-1)
  expect(timeout).toBeLessThan(inputs.findIndex(line => line.startsWith("'unlock-keychain'")))
  expect(deletedKeychain()).toBe(true)
})

test('canonicalizes a symlinked temporary directory before creating the keychain', () => {
  const real = join(root, 'real-temp')
  const alias = join(root, 'alias-temp')
  mkdirSync(real)
  symlinkSync(real, alias, 'dir')
  const output = buildIpa(values, 'dev', '109', alias, home, {
    run, check: () => UUID, verifyMetadata: () => {}, verifySignature: () => {}, projectFile: project
  })
  expect(existsSync(output)).toBe(true)
  const create = commands.find(([, , input]) => input?.startsWith("'create-keychain'"))
  expect(create[2]).toContain(real + '/')
  expect(create[2]).not.toContain(alias + '/')
  expect(searchList).toEqual([LOGIN])
})

test('a failed archive cleans up and publishes nothing', () => {
  const failing = (command, args, options) => {
    if (command === 'xcodebuild') throw new Error('failed')
    return run(command, args, options)
  }
  expect(() => build({ run: failing })).toThrow('xcodebuild')
  expect(searchList).toEqual([LOGIN])
  expect(existsSync(join(root, 'App.ipa'))).toBe(false)
  expect(deletedKeychain()).toBe(true)
  expectCleanedUp()
})

test('never overwrites or removes an existing profile or output', () => {
  mkdirSync(dirname(profile), { recursive: true })
  writeFileSync(profile, 'other')
  expect(() => build()).toThrow('EEXIST')
  expect(readFileSync(profile, 'utf8')).toBe('other')
  writeFileSync(join(root, 'App.ipa'), 'other')
  expect(() => build()).toThrow('already exists')
  expect(readFileSync(join(root, 'App.ipa'), 'utf8')).toBe('other')
})

test('does not overwrite a search list changed by someone else', () => {
  const concurrent = (command, args, options) => {
    const result = run(command, args, options)
    if (command === 'xcodebuild' && args.includes('archive')) searchList.push('/other/keychain')
    return result
  }
  expect(() => build({ run: concurrent })).toThrow('changed concurrently')
  expect(searchList).toContain('/other/keychain')
  expect(existsSync(join(root, 'App.ipa'))).toBe(false)
  expectCleanedUp()
})

test('a failed keychain cleanup publishes nothing', () => {
  const failing = (command, args, options) => {
    if (options.input?.startsWith("'delete-keychain'")) throw new Error('failed')
    return run(command, args, options)
  }
  expect(() => build({ run: failing })).toThrow('security')
  expect(existsSync(profile)).toBe(false)
  expect(existsSync(join(root, 'App.ipa'))).toBe(false)
})
