#!/usr/bin/env node
/** Check App configuration inside an IPA; signature validation is separate. */
import { parseArgs } from 'node:util'
import { matches, POSITIVE_PATTERN, runCli } from './cli.mjs'
import { isMain } from './is-main.mjs'
import { config, versionName } from './mobile-config.mjs'
import { parsePlist } from './plist.mjs'
import { withZip } from './zip.mjs'

export const APP_INFO_PATTERN = /^Payload\/[^/]+\.app\/Info\.plist$/

/** Reject an IPA whose actual app, Firebase or Capacitor metadata differs. */
export function verifyIpa(path, environment, buildNumber) {
  const urls = config.serverUrls
  if (!Object.hasOwn(urls, environment)) throw new Error('environment must be dev or ua')
  if (!matches(POSITIVE_PATTERN, buildNumber)) throw new Error('build number must be a positive decimal integer')

  const [info, firebase, capacitor] = withZip(path, (entries, read) => {
    const apps = entries.filter(entry => APP_INFO_PATTERN.test(entry.name))
    if (apps.length !== 1) throw new Error('IPA must contain exactly one top-level app Info.plist')
    const prefix = apps[0].name.slice(0, -'Info.plist'.length)
    const unique = name => {
      const found = entries.filter(entry => entry.name === prefix + name)
      if (found.length !== 1) throw new Error(`IPA must contain exactly one ${name}`)
      return read(found[0])
    }
    return [
      parsePlist(unique('Info.plist')),
      parsePlist(unique('GoogleService-Info.plist')),
      JSON.parse(unique('capacitor.config.json').toString('utf8'))
    ]
  })

  const expected = [
    ['CFBundleIdentifier', info.CFBundleIdentifier, config.appId],
    ['CFBundleShortVersionString', info.CFBundleShortVersionString, versionName(buildNumber)],
    ['CFBundleVersion', info.CFBundleVersion, `10${buildNumber}`],
    ['Firebase BUNDLE_ID', firebase.BUNDLE_ID, config.firebase.iosBundleId ?? config.appId],
    ['Firebase PROJECT_ID', firebase.PROJECT_ID, config.firebase.projectId ?? config.gcpProject],
    ['Firebase GOOGLE_APP_ID', firebase.GOOGLE_APP_ID, config.firebase.iosAppId],
    ['Capacitor appId', capacitor.appId, config.appId],
    ['Capacitor server.url', capacitor.server?.url, urls[environment]]
  ]
  for (const [name, actual, wanted] of expected) {
    if (actual !== wanted) throw new Error(`${name} does not match the expected ${environment} configuration`)
  }
}

if (isMain(import.meta.url)) {
  await runCli('App IPA verification', () => {
    const { values, positionals } = parseArgs({
      options: { environment: { type: 'string' }, 'build-number': { type: 'string' } },
      allowPositionals: true
    })
    if (positionals.length !== 1 || !values.environment || !values['build-number']) {
      throw new Error('Usage: <ipa> --environment <env> --build-number <n>')
    }
    verifyIpa(positionals[0], values.environment, values['build-number'])
    console.log('App IPA configuration verified; verify its signature separately')
  })
}
