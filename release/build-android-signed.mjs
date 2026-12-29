#!/usr/bin/env node
/** Build App Android with signing values supplied by the CI secret provider. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isObject, runCli, same, withoutSecrets } from './cli.mjs'
import { isMain } from './is-main.mjs'
import { config } from './mobile-config.mjs'

const SIGNING_ENV = {
  keystore_base64: 'ANDROID_KEYSTORE_BASE64',
  store_password: 'ANDROID_STORE_PASSWORD',
  key_alias: 'ANDROID_KEY_ALIAS',
  key_password: 'ANDROID_KEY_PASSWORD'
}

/** Read the four signing values supplied to this CI step. */
export function loadSecret(environment) {
  const values = Object.fromEntries(Object.entries(SIGNING_ENV).map(([field, name]) => [field, environment[name]]))
  if (Object.values(values).some(value => !value)) throw new Error('Missing Android signing secret')
  return values
}

/** Use an owner-only temporary keystore and remove it after the build. */
export function signedBuild(secret, tempRoot, { run = execFileSync } = {}) {
  if (!isObject(secret) || !same(Object.keys(secret).sort(), Object.keys(SIGNING_ENV).sort())) {
    throw new Error('Invalid Android signing secret fields')
  }
  for (const name of ['store_password', 'key_alias', 'key_password']) {
    const value = secret[name]
    if (typeof value !== 'string' || !value || value.length > 1024 || /[\r\n\0]/.test(value)) {
      throw new Error(`Invalid Android signing field: ${name}`)
    }
  }
  const encoded = secret.keystore_base64
  if (typeof encoded !== 'string' || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error('Invalid Android keystore encoding')
  }
  const keystore = Buffer.from(encoded, 'base64')
  if (keystore.length === 0 || keystore.length > 65_536) throw new Error('Invalid Android keystore size')

  const directory = mkdtempSync(join(tempRoot, 'mobile-signing-'))
  try {
    const store = join(directory, 'upload.keystore')
    writeFileSync(store, keystore, { flag: 'wx', mode: 0o600 })
    const env = {
      ...withoutSecrets(process.env, [
        ...Object.values(SIGNING_ENV), 'MOBILE_RELEASE_ACCESS_TOKEN', 'INFISICAL_TOKEN',
        'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL'
      ]),
      MOBILE_ANDROID_STORE_FILE: store,
      MOBILE_ANDROID_STORE_PASSWORD: secret.store_password,
      MOBILE_ANDROID_KEY_ALIAS: secret.key_alias,
      MOBILE_ANDROID_KEY_PASSWORD: secret.key_password,
      MOBILE_REQUIRE_ANDROID_SIGNING: 'true',
      MOBILE_APP_ID: config.appId
    }
    // A path from the repository root; Gradle itself runs inside the Android project.
    const initScript = config.android?.initScript
    const args = [
      '--no-daemon', ...(initScript ? ['--init-script', resolve(initScript)] : []), config.android?.gradleTask ?? 'bundleRelease'
    ]
    run('./gradlew', args, { cwd: `${config.appDir}/android`, env, stdio: 'inherit' })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url)) {
  await runCli('App Android signed build', () => {
    const tempRoot = process.env.RUNNER_TEMP
    if (!tempRoot || !existsSync(tempRoot)) throw new Error('RUNNER_TEMP must be an existing directory')
    signedBuild(loadSecret(process.env), tempRoot)
  })
}
