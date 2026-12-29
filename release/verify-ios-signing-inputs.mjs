#!/usr/bin/env node
/** Check App signing inputs before using them on a macOS build runner. */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isObject, runCli, same } from './cli.mjs'
import { exec } from './exec.mjs'
import { isMain } from './is-main.mjs'
import { config } from './mobile-config.mjs'
import { parsePlist } from './plist.mjs'

export const NAMES = ['IOS_DISTRIBUTION_P12_BASE64', 'IOS_DISTRIBUTION_P12_PASSWORD', 'IOS_PROVISIONING_PROFILE_BASE64']
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/
const UUID_PATTERN = /^[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$/

/** Read the iOS signing values supplied to this CI step. */
export function loadInputs(environment) {
  const values = Object.fromEntries(NAMES.map(name => [name, environment[name]]))
  if (Object.values(values).some(value => !value)) throw new Error('Missing iOS signing inputs')
  return values
}

export function decodeBase64(value) {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) {
    throw new Error('Invalid signing input encoding')
  }
  return Buffer.from(value, 'base64')
}

/** Check the P12 key and App profile against the independently pinned certificate. */
export function checkInputs(values, { run = exec, now = new Date() } = {}) {
  if (!isObject(values) || !same(Object.keys(values).sort(), [...NAMES].sort())) throw new Error('Missing iOS signing inputs')
  const password = values[NAMES[1]]
  if (typeof password !== 'string' || !password || password.length > 1024 || /[\r\n\0]/.test(password)) {
    throw new Error('Invalid P12 password')
  }
  const p12 = decodeBase64(values[NAMES[0]])
  const profile = decodeBase64(values[NAMES[2]])
  if (p12.length === 0 || p12.length > 131_072 || profile.length === 0 || profile.length > 1024 * 1024) {
    throw new Error('Invalid signing input size')
  }
  const env = Object.fromEntries(
    ['PATH', 'HOME', 'TMPDIR', 'SYSTEMROOT'].filter(key => key in process.env).map(key => [key, process.env[key]])
  )
  env.MOBILE_P12_CHECK_PASSWORD = password

  const openssl = (args, input) => {
    try {
      return run('openssl', args, { input, env, timeout: 30_000 }).stdout
    } catch {
      throw new Error('Could not validate iOS signing inputs')
    }
  }

  const directory = mkdtempSync(join(tmpdir(), 'mobile-ios-inputs-'))
  let der
  let decoded
  try {
    const path = join(directory, 'distribution.p12')
    writeFileSync(path, p12, { flag: 'wx', mode: 0o600 })
    const common = ['pkcs12', '-in', path, '-passin', 'env:MOBILE_P12_CHECK_PASSWORD']
    const certificate = openssl([...common, '-clcerts', '-nokeys'])
    der = openssl(['x509', '-outform', 'DER'], certificate)
    if (createHash('sha256').update(der).digest('hex') !== config.apple.certificateSha256) {
      throw new Error('P12 certificate does not match pinned App certificate')
    }
    openssl(['x509', '-noout', '-checkend', '0'], certificate)
    const publicDer = openssl(['pkey', '-pubin', '-outform', 'DER'], openssl(['x509', '-pubkey', '-noout'], certificate))
    const privateKey = openssl([...common, '-nocerts', '-nodes'])
    if (!publicDer.equals(openssl(['pkey', '-pubout', '-outform', 'DER'], privateKey))) {
      throw new Error('P12 private key does not match its certificate')
    }
    decoded = openssl(['cms', '-verify', '-inform', 'DER', '-noverify'], profile)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  let data
  try {
    data = parsePlist(decoded)
  } catch {
    throw new Error('Invalid provisioning profile')
  }
  const { Entitlements: entitlements, ExpirationDate: expiry, DeveloperCertificates: certificates, UUID: uuid } = data ?? {}
  if (
    typeof uuid !== 'string' ||
    !UUID_PATTERN.test(uuid) ||
    !(expiry instanceof Date) ||
    !(expiry > now) ||
    !Array.isArray(certificates) ||
    !certificates.some(item => Buffer.isBuffer(item) && item.equals(der)) ||
    entitlements?.['application-identifier'] !== `${config.apple.teamId}.${config.appId}` ||
    entitlements['aps-environment'] !== 'production' ||
    entitlements['get-task-allow'] !== false
  ) {
    throw new Error('Provisioning profile does not match App signing requirements')
  }
  return uuid
}

if (isMain(import.meta.url)) {
  await runCli('App iOS signing input check', () => {
    checkInputs(loadInputs(process.env))
    console.log('App iOS signing inputs match the pinned certificate and profile requirements')
  })
}
