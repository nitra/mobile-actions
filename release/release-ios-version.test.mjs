import { expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { basename } from 'node:path'
import { release } from './release-ios-version.mjs'

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const env = {
  MOBILE_ENV: 'ua',
  CI_BUILD_NUMBER: '109',
  MOBILE_IPA_SHA256: 'a'.repeat(64),
  MOBILE_IOS_LOCK_GENERATION: '456',
  APP_STORE_CONNECT_API_JSON: JSON.stringify({
    issuer_id: '57246542-96fe-1a63-e053-0824d011072a',
    key_id: '2X9R4HXF34',
    private_key_p8: privateKey.export({ type: 'pkcs8', format: 'pem' })
  })
}

test('prepares, adds release notes and submits the exact build in order', () => {
  const calls = []
  let recorded = false
  release(
    env,
    (command, [script, ...args]) => {
      expect(command).toBe(process.execPath)
      calls.push([basename(script), ...args])
      recorded ||= script.endsWith('/record-ios-delivery.mjs')
      return { status: 0 }
    },
    () => recorded
  )
  expect(calls).toEqual([
    ['prepare-ios-version.mjs', '--build-number', '109', '--ipa-sha256', 'a'.repeat(64)],
    ['set-ios-release-notes.mjs', '--build-number', '109'],
    ['submit-ios-review.mjs', '--build-number', '109', '--ipa-sha256', 'a'.repeat(64)],
    ['record-ios-delivery.mjs', '--environment', 'ua', '--build-number', '109', '--ipa-sha256', 'a'.repeat(64)]
  ])
})

test('stops after failure and rejects missing lock', () => {
  const calls = []
  expect(() =>
    release(
      env,
      (_command, [script]) => {
        calls.push(basename(script))
        return { status: script.endsWith('/set-ios-release-notes.mjs') ? 1 : 0 }
      },
      () => false
    )
  ).toThrow('App Store Connect operation failed')
  expect(calls).toEqual(['prepare-ios-version.mjs', 'set-ios-release-notes.mjs'])
  expect(() => release({ ...env, MOBILE_IOS_LOCK_GENERATION: '' })).toThrow('missing lock')
  expect(() => release({ ...env, MOBILE_ENV: 'dev' })).toThrow('missing lock')
})

test('does not repeat a production delivery with a matching receipt', () => {
  release(
    env,
    () => {
      throw new Error('Store operation must not run')
    },
    () => true
  )
})

test('requires a verified delivery receipt after submitting', () => {
  expect(() => release(env, () => ({ status: 0 }), () => false)).toThrow('Missing iOS delivery receipt')
})
