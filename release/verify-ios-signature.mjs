#!/usr/bin/env node
/** Verify App IPA signature, pinned signing certificate and entitlements on macOS. */
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { DIGEST_PATTERN, runCli } from './cli.mjs'
import { exec } from './exec.mjs'
import { isMain } from './is-main.mjs'
import { config } from './mobile-config.mjs'
import { parsePlist } from './plist.mjs'
import { APP_INFO_PATTERN } from './verify-ios-ipa.mjs'
import { withZip } from './zip.mjs'

const MAX_UNPACKED = 2 * 1024 * 1024 * 1024

/** Extract a checked archive and return the app directory. */
function extract(ipa, root) {
  return withZip(ipa, (entries, read) => {
    const names = entries.map(entry => entry.name)
    if (names.length !== new Set(names).size || entries.reduce((sum, entry) => sum + entry.size, 0) > MAX_UNPACKED) {
      throw new Error('Invalid or oversized IPA archive')
    }
    for (const { name, mode } of entries) {
      const parts = name.replace(/\/$/, '').split('/')
      if (name.includes('\\') || (mode & 0o170000) === 0o120000 || parts.some(part => ['', '.', '..'].includes(part))) {
        throw new Error('Unsafe IPA archive entry')
      }
    }
    const apps = names.filter(name => APP_INFO_PATTERN.test(name))
    if (apps.length !== 1) throw new Error('IPA must contain one top-level app')
    for (const entry of entries) {
      const target = join(root, entry.name)
      if (entry.name.endsWith('/')) mkdirSync(target, { recursive: true })
      else {
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, read(entry), { flag: 'wx' })
      }
    }
    // Permissions last, so a read-only directory cannot block its own files.
    for (const entry of entries) if (entry.mode & 0o777) chmodSync(join(root, entry.name), entry.mode & 0o777)
    return join(root, dirname(apps[0]))
  })
}

/** Verify an IPA against an independently confirmed SHA-256 leaf certificate. */
export function verifyIosSignature(ipa, fingerprint, { run = exec, env } = {}) {
  const expected = String(fingerprint).replaceAll(':', '').toLowerCase()
  if (!DIGEST_PATTERN.test(expected)) throw new Error('Expected SHA-256 certificate fingerprint')
  const root = mkdtempSync(join(tmpdir(), 'mobile-ipa-verify-'))
  try {
    const app = extract(ipa, root)
    const prefix = join(root, 'signing-cert-')
    let leaf
    let entitlements
    try {
      run('codesign', ['--verify', '--deep', '--strict', app], { env, timeout: 120_000 })
      run('codesign', ['-d', `--extract-certificates=${prefix}`, app], { env, timeout: 30_000 })
      leaf = readFileSync(`${prefix}0`)
      entitlements = run('codesign', ['-d', '--entitlements', '-', '--xml', app], { env, timeout: 30_000 }).stdout
    } catch {
      throw new Error('IPA signature verification failed')
    }
    if (createHash('sha256').update(leaf).digest('hex') !== expected) {
      throw new Error('IPA signing certificate fingerprint does not match')
    }
    let values
    try {
      values = parsePlist(entitlements)
    } catch {
      throw new Error('Invalid signed entitlements')
    }
    const required = {
      'application-identifier': `${config.apple.teamId}.${config.appId}`,
      'com.apple.developer.team-identifier': config.apple.teamId,
      'aps-environment': 'production',
      'get-task-allow': false
    }
    if (Object.entries(required).some(([key, value]) => values?.[key] !== value)) {
      throw new Error('IPA signed entitlements do not match App production requirements')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url)) {
  await runCli('App IPA signature verification', () => {
    const { values, positionals } = parseArgs({
      options: { 'certificate-sha256': { type: 'string' } },
      allowPositionals: true
    })
    if (positionals.length !== 1 || !values['certificate-sha256']) throw new Error('Usage: <ipa> --certificate-sha256 <hex>')
    verifyIosSignature(positionals[0], values['certificate-sha256'])
    console.log('App IPA signature, certificate fingerprint and entitlements verified')
  })
}
