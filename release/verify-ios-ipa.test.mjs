import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeZip } from '../tests/zip-fixture.mjs'
import { config } from './mobile-config.mjs'
import { buildPlist } from './plist.mjs'
import { verifyIpa } from './verify-ios-ipa.mjs'

const urls = config.serverUrls
const APP = 'Payload/App.app/'

function createIpa({ bundleId = config.appId, url = urls.dev, project = config.gcpProject, extra = [] } = {}) {
  const path = join(mkdtempSync(join(tmpdir(), 'ipa-')), 'App.ipa')
  const info = { CFBundleIdentifier: bundleId, CFBundleShortVersionString: '1.0.109', CFBundleVersion: '10109' }
  const firebase = { BUNDLE_ID: config.appId, PROJECT_ID: project, GOOGLE_APP_ID: config.firebase.iosAppId }
  writeZip(path, [
    { name: `${APP}Info.plist`, data: buildPlist(info) },
    { name: `${APP}GoogleService-Info.plist`, data: buildPlist(firebase) },
    { name: `${APP}capacitor.config.json`, data: JSON.stringify({ appId: config.appId, server: { url } }) },
    ...extra
  ])
  return path
}

test('accepts matching dev and ua', () => {
  for (const [environment, url] of Object.entries(urls)) verifyIpa(createIpa({ url }), environment, '109')
})

test('rejects a wrong app, URL, Firebase project or version', () => {
  const cases = [
    [{ bundleId: 'cloud.other.app' }, '109'],
    [{ url: urls.ua }, '109'],
    [{ project: 'other-project' }, '109'],
    [{}, '110'],
    [{}, '0109']
  ]
  for (const [overrides, number] of cases) expect(() => verifyIpa(createIpa(overrides), 'dev', number)).toThrow()
})

test('rejects a second app or a duplicated file', () => {
  for (const name of ['Payload/Other.app/Info.plist', `${APP}capacitor.config.json`]) {
    expect(() => verifyIpa(createIpa({ extra: [{ name, data: '{}' }] }), 'dev', '109')).toThrow('exactly one')
  }
})
