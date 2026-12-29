import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
// Forgejo runners reach the action through a symlink; a script must not silently do nothing there.
const linked = join(mkdtempSync(join(tmpdir(), 'cli-')), 'release')
symlinkSync(here, linked)

const scripts = [
  'assign-play-track', 'auto-resume-play', 'build-android-signed', 'commit-play-edit', 'inspect-play-edit',
  'inspect-play-floor', 'inspect-play-release', 'release-play-bundle', 'resume-play-commit', 'scan-play-retries',
  'upload-android-bundle', 'verify-android-aab', 'verify-android-signature', 'with-play-lock',
  'assign-ios-testflight', 'auto-resume-ios', 'build-ios-signed', 'check-ios-delivery', 'inspect-ios-build',
  'inspect-ios-processing', 'ios-store-floor', 'prepare-ios-version', 'record-ios-delivery', 'scan-ios-deliveries',
  'set-ios-release-notes', 'submit-ios-review', 'upload-ios-ipa', 'verify-ios-ipa', 'verify-ios-signature',
  'verify-ios-signing-inputs', 'with-ios-lock'
]

for (const name of scripts) {
  test(`${name} fails loudly without inputs`, () => {
    const env = { PATH: process.env.PATH, MOBILE_CONFIG: process.env.MOBILE_CONFIG }
    const result = spawnSync('node', [join(linked, `${name}.mjs`)], { env, encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('failed:')
  })
}
