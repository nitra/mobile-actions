#!/usr/bin/env node
/** Build and verify a App IPA with a short-lived macOS signing keychain. */
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, constants, chmodSync } from 'node:fs'
import { basename, join } from 'node:path'
import { matches, POSITIVE_PATTERN, runCli, same } from './cli.mjs'
import { exec } from './exec.mjs'
import { isMain } from './is-main.mjs'
import { config } from './mobile-config.mjs'
import { buildPlist, parsePlist } from './plist.mjs'
import { verifyIpa } from './verify-ios-ipa.mjs'
import { verifyIosSignature } from './verify-ios-signature.mjs'
import { checkInputs, decodeBase64, loadInputs, NAMES } from './verify-ios-signing-inputs.mjs'

const configuration = () => config.apple.configuration ?? config.apple.scheme
const signingIdentity = () => config.apple.signingIdentity ?? 'iPhone Distribution'

/** Set manual signing only on the app's signing configuration, never on package targets. */
export function configureAppSigning(project, uuid) {
  const { objects } = project
  const targets = Object.values(objects).filter(item => item.isa === 'PBXNativeTarget' && item.name === 'App')
  if (targets.length !== 1) throw new Error('Expected exactly one App target')
  const configs = objects[targets[0].buildConfigurationList].buildConfigurations
    .map(key => objects[key])
    .filter(item => item.name === configuration())
  if (configs.length !== 1 || configs[0].buildSettings.PRODUCT_BUNDLE_IDENTIFIER !== config.appId) {
    throw new Error('Expected one App signing target configuration')
  }
  const flags = configs[0].buildSettings.OTHER_LDFLAGS
  // Xcode 27 removed ld64.
  if (Array.isArray(flags)) configs[0].buildSettings.OTHER_LDFLAGS = flags.filter(flag => flag !== '-ld64')
  Object.assign(configs[0].buildSettings, {
    CODE_SIGN_STYLE: 'Manual',
    CODE_SIGN_IDENTITY: signingIdentity(),
    DEVELOPMENT_TEAM: config.apple.teamId,
    PROVISIONING_PROFILE_SPECIFIER: uuid
  })
  return project
}

const quote = value => `'${String(value).replaceAll("'", `'"'"'`)}'`

/** Split `security` output into its (quoted) words. */
export function shellWords(text) {
  const words = text.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s"'])+/g) ?? []
  return words.map(word =>
    word.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_all, double, single) => single ?? double.replace(/\\(["\\$`])/g, '$1'))
  )
}

/** Use a disposable keychain and install only the verified App profile. */
export function buildIpa(
  values,
  environment,
  number,
  tempRoot,
  home,
  {
    run = exec, check = checkInputs, verifyMetadata = verifyIpa, verifySignature = verifyIosSignature,
    projectFile = join(config.appDir, 'ios/App/App.xcodeproj/project.pbxproj')
  } = {}
) {
  if (!['dev', 'ua'].includes(environment) || !matches(POSITIVE_PATTERN, number) || !tempRoot || !home || !existsSync(tempRoot) || !existsSync(home)) {
    throw new Error('Invalid iOS build inputs')
  }
  const password = values?.[NAMES[1]]
  if (!matches(/^[A-Za-z0-9+/=]{8,128}$/, password)) throw new Error('Unsupported P12 password format')
  const uuid = check(values)
  const profile = decodeBase64(values[NAMES[2]])
  const bundle = decodeBase64(values[NAMES[0]])
  const env = Object.fromEntries(
    ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'DEVELOPER_DIR', 'LANG'].filter(key => key in process.env).map(key => [key, process.env[key]])
  )
  Object.assign(env, { CI_BUILD_NUMBER: number, MOBILE_ENV: environment })

  const command = (name, args, { input, inherit = false, timeout = 60_000 } = {}) => {
    try {
      return run(name, args, { input, env, inherit, timeout })
    } catch {
      throw new Error(`iOS signing command failed: ${basename(name)}`)
    }
  }
  const security = (...args) => {
    // Feed security commands over stdin; P12 and keychain passwords never enter argv.
    const result = command('/usr/bin/security', ['-i'], { input: `${args.map(quote).join(' ')}\n` })
    if (String(result.stderr).toLowerCase().includes('error:')) throw new Error('Temporary keychain operation failed')
    return String(result.stdout)
  }

  const output = join(tempRoot, 'App.ipa')
  if (existsSync(output)) throw new Error('App IPA output already exists')
  const profileDirectory = join(home, 'Library/Developer/Xcode/UserData/Provisioning Profiles')
  mkdirSync(profileDirectory, { recursive: true })
  const profilePath = join(profileDirectory, `${uuid}.mobileprovision`)
  // macOS security canonicalizes /var to /private/var in its keychain search list.
  const root = mkdtempSync(join(realpathSync(tempRoot), 'mobile-ios-build-'))
  try {
    const p12 = join(root, 'identity.p12')
    const chain = join(root, 'signing.keychain-db')
    writeFileSync(p12, bundle, { mode: 0o600 })
    const keychainPassword = randomBytes(24).toString('hex')
    let profileInstalled = false
    let chainCreated = false
    let originalProject
    let originalSearch
    let expectedSearch
    let candidate
    try {
      writeFileSync(profilePath, profile, { flag: 'wx', mode: 0o600 })
      profileInstalled = true
      originalSearch = shellWords(security('list-keychains', '-d', 'user'))
      if (originalSearch.includes(chain)) throw new Error('Temporary keychain already in search list')
      expectedSearch = [chain, ...originalSearch]
      security('create-keychain', '-p', keychainPassword, chain)
      chainCreated = true
      // A cold archive can outlast the default five-minute keychain timeout.
      security('set-keychain-settings', '-l', '-u', '-t', '7200', chain)
      security('unlock-keychain', '-p', keychainPassword, chain)
      security('import', p12, '-k', chain, '-f', 'pkcs12', '-P', password, '-x', '-T', '/usr/bin/codesign')
      security('set-key-partition-list', '-S', 'apple-tool:,apple:', '-k', keychainPassword, chain)
      security('list-keychains', '-d', 'user', '-s', ...expectedSearch)
      const identities = security('find-identity', '-v', '-p', 'codesigning', chain)
      // Without a pinned SHA-1 any identity of the disposable keychain will do: the exported IPA
      // is still checked against the SHA-256 fingerprint.
      if (!new RegExp(`\\b${config.apple.certificateSha1 ?? '[0-9A-F]{40}'}\\b`, 'i').test(identities)) {
        throw new Error('App certificate is not a valid code-signing identity on the runner')
      }
      const archive = join(root, 'App.xcarchive')
      const exported = join(root, 'export')
      const options = join(root, 'export.plist')
      writeFileSync(options, buildPlist({
        method: 'app-store-connect',
        signingStyle: 'manual',
        teamID: config.apple.teamId,
        signingCertificate: signingIdentity(),
        provisioningProfiles: { [config.appId]: uuid },
        manageAppVersionAndBuildNumber: false
      }))
      originalProject = readFileSync(projectFile)
      const converted = command('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', projectFile])
      writeFileSync(projectFile, buildPlist(configureAppSigning(parsePlist(converted.stdout), uuid)))
      const source = config.apple.workspace
        ? ['-workspace', `${config.appDir}/${config.apple.workspace}`]
        : ['-project', `${config.appDir}/ios/App/App.xcodeproj`]
      const settings = Object.entries(config.apple.buildSettings ?? {})
        .map(([key, value]) => `${key}=${String(value).replaceAll('{number}', number)}`)
      command('xcodebuild', [...source, '-scheme', config.apple.scheme,
        '-configuration', configuration(), '-destination', 'generic/platform=iOS', '-archivePath', archive, ...settings, 'archive'],
        { inherit: true, timeout: 3_600_000 })
      command('xcodebuild', ['-exportArchive', '-archivePath', archive, '-exportPath', exported, '-exportOptionsPlist', options],
        { inherit: true, timeout: 1_800_000 })
      const candidates = readdirSync(exported).filter(name => name.endsWith('.ipa'))
      if (candidates.length !== 1 || lstatSync(join(exported, candidates[0])).isSymbolicLink()) {
        throw new Error('Expected exactly one exported IPA')
      }
      candidate = join(exported, candidates[0])
      verifyMetadata(candidate, environment, number)
      verifySignature(candidate, config.apple.certificateSha256, { env })
    } finally {
      try {
        if (originalProject !== undefined) writeFileSync(projectFile, originalProject)
      } finally {
        try {
          if (expectedSearch !== undefined) {
            const current = shellWords(security('list-keychains', '-d', 'user'))
            if (same(current.filter(item => item !== chain), originalSearch)) {
              security('list-keychains', '-d', 'user', '-s', ...originalSearch)
            } else if (!same(current, originalSearch)) {
              throw new Error('Keychain search list changed concurrently; reconcile runner')
            }
          }
        } finally {
          try {
            if (chainCreated || existsSync(chain)) security('delete-keychain', chain)
          } finally {
            if (profileInstalled) rmSync(profilePath, { force: true })
          }
        }
      }
    }
    copyFileSync(candidate, output, constants.COPYFILE_EXCL)
    chmodSync(output, 0o600)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  return output
}

if (isMain(import.meta.url)) {
  await runCli('App iOS build', () => {
    // A cancelled job must still reach the cleanup above: the signal stops the child tool,
    // and these handlers keep this process alive to remove the keychain and profile.
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {})
    const env = process.env
    const result = buildIpa(loadInputs(env), env.MOBILE_ENV, env.CI_BUILD_NUMBER, env.RUNNER_TEMP, env.HOME)
    console.log(`Verified App IPA: ${result}`)
  })
}
