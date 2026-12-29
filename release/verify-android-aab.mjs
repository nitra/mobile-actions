#!/usr/bin/env node
/** Check App configuration inside an AAB; signature validation is separate. */
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { matches, POSITIVE_PATTERN, runCli, withoutSecrets } from './cli.mjs'
import { isMain } from './is-main.mjs'
import { config, versionName } from './mobile-config.mjs'
import { readZipEntry } from './zip.mjs'

const ANDROID = 'http://schemas.android.com/apk/res/android'
// Web code names these at runtime, so resource shrinking cannot see that use.
const DEFAULT_RUNTIME_RESOURCES = ['drawable/ic_notify']

/** Return bundletool output, failing if the tool cannot inspect the bundle. */
export function bundletool(java, tool, bundle, args, { run = execFileSync } = {}) {
  return String(
    run(java, ['-jar', tool, 'dump', ...args, `--bundle=${bundle}`], {
      env: withoutSecrets(process.env),
      stdio: 'pipe',
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024
    })
  )
}

/** Accept only one unqualified string value, without configuration variants. */
export function resourceValue(output) {
  const entries = output
    .split('\n')
    .filter(line => /^\s*\([^)]*\) - /.test(line))
    .map(line => line.trim())
  const value = entries.length === 1 && /^\(default\) - \[STR\] "([^"\n]*)"$/.exec(entries[0])
  if (!value) throw new Error('Firebase resource must contain exactly one default string value')
  return value[1]
}

/** Attributes of the root <manifest> element as printed by bundletool. */
export function manifestAttributes(xml) {
  const root = /^\s*(?:<\?xml[^>]*\?>\s*)?<manifest((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*\/?>/.exec(xml)
  if (!root) throw new Error('Unexpected AAB manifest')
  const attributes = Object.fromEntries([...root[1].matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)].map(m => [m[1], m[2]]))
  if (attributes['xmlns:android'] !== ANDROID) throw new Error('Unexpected AAB manifest namespace')
  return attributes
}

/** Reject an AAB whose actual app, Firebase or Capacitor metadata differs. */
export function verifyAab(path, environment, buildNumber, tool, { java = 'java', dump = bundletool } = {}) {
  const urls = config.serverUrls
  if (!Object.hasOwn(urls, environment)) throw new Error('environment must be dev or ua')
  if (!matches(POSITIVE_PATTERN, buildNumber) || Number(buildNumber) > 2_100_000_000) {
    throw new Error('build number must be a positive Android version code')
  }

  const manifest = manifestAttributes(dump(java, tool, path, ['manifest']))
  const resource = name => resourceValue(dump(java, tool, path, ['resources', `--resource=string/${name}`, '--values']))
  const firebaseApp = resource('google_app_id')
  const firebaseProject = resource('project_id')
  for (const name of config.androidRuntimeResources ?? DEFAULT_RUNTIME_RESOURCES) {
    const output = dump(java, tool, path, ['resources', `--resource=${name}`, '--values'])
    if (!output.includes('[FILE]')) throw new Error(`AAB lost the runtime resource ${name}`)
  }
  const capacitor = JSON.parse(readZipEntry(path, 'base/assets/capacitor.config.json').toString('utf8'))

  const expected = [
    ['package', manifest.package, config.appId],
    ['versionCode', manifest['android:versionCode'], buildNumber],
    ['versionName', manifest['android:versionName'], versionName(buildNumber)],
    ['Firebase google_app_id', firebaseApp, config.firebase.androidAppId],
    ['Firebase project_id', firebaseProject, config.firebase.projectId ?? config.gcpProject],
    ['Capacitor appId', capacitor.appId, config.appId],
    ['Capacitor server.url', capacitor.server?.url, urls[environment]]
  ]
  for (const [name, actual, wanted] of expected) {
    if (actual !== wanted) throw new Error(`${name} does not match the expected ${environment} configuration`)
  }
}

if (isMain(import.meta.url)) {
  await runCli('App AAB verification', () => {
    const { values, positionals } = parseArgs({
      options: {
        environment: { type: 'string' },
        'build-number': { type: 'string' },
        bundletool: { type: 'string' },
        java: { type: 'string' }
      },
      allowPositionals: true
    })
    if (positionals.length !== 1 || !values.environment || !values['build-number'] || !values.bundletool) {
      throw new Error('Usage: <aab> --environment <env> --build-number <n> --bundletool <jar>')
    }
    verifyAab(positionals[0], values.environment, values['build-number'], values.bundletool, { java: values.java })
    console.log('App AAB configuration verified; verify its signature separately')
  })
}
