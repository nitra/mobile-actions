import { readFileSync } from 'node:fs'
import { env } from 'node:process'

const plainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)

const merge = (base, override) =>
  plainObject(base) && plainObject(override)
    ? Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(override)])].map(key => [
      key, key in override ? merge(base[key], override[key]) : base[key]
    ]))
    : override

/**
 * Apply `environments.<MOBILE_ENV>` over the shared settings and take the public
 * certificate fingerprint from the caller when the file does not pin it.
 */
export function resolveConfig(raw, environment) {
  const { environments, ...base } = raw
  let result = base
  if (environments !== undefined) {
    // Falling back to one environment here would address the other application.
    if (!plainObject(environments) || !Object.hasOwn(environments, environment.MOBILE_ENV ?? '')) {
      throw new Error('MOBILE_ENV must name one of the configured environments')
    }
    result = merge(base, environments[environment.MOBILE_ENV])
  }
  if (result.apple && !result.apple.certificateSha256) {
    const fingerprint = (environment.IOS_CERTIFICATE_SHA256 ?? '').replaceAll(':', '').toLowerCase()
    if (/^[a-f0-9]{64}$/.test(fingerprint)) result = { ...result, apple: { ...result.apple, certificateSha256: fingerprint } }
  }
  if (result.versionPrefix !== undefined && !/^[1-9]\d*\.(0|[1-9]\d*)$/.test(result.versionPrefix)) {
    throw new Error('Invalid version prefix')
  }
  return result
}

/** Project settings of the calling repository (MOBILE_CONFIG, default .forgejo/mobile.json). */
export const config = resolveConfig(JSON.parse(readFileSync(env.MOBILE_CONFIG || '.forgejo/mobile.json', 'utf8')), env)

/** `major.minor` of the store version; the build number is the patch. */
export const versionPrefix = config.versionPrefix ?? '1.0'

export const versionName = number => `${versionPrefix}.${number}`

// Legacy bucket layouts remain unchanged unless an application selects shared storage.
const hasShared = 'sharedStorage' in config
export const shared = hasShared ? config.sharedStorage : null

if (
  hasShared &&
  (typeof shared !== 'object' ||
    shared === null ||
    Object.keys(shared).sort().join(',') !== 'app,bucket' ||
    typeof shared.app !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(shared.app) ||
    typeof shared.bucket !== 'string' ||
    !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(shared.bucket))
) {
  throw new Error('Invalid shared storage configuration')
}

export const buckets = shared
  ? { reservations: shared.bucket, playLocks: shared.bucket, iosLocks: shared.bucket }
  : config.buckets

/** Map a logical record name to its app and platform scoped GCS path. */
export function recordName(name) {
  if (!shared) return name
  const match = /^(android|ios)(?:-([a-z-]+))?\/(.+)$/.exec(name)
  if (!match || name.includes('..')) throw new Error('Invalid mobile record name')
  const [, platform, kind, tail] = match
  return `apps/${shared.app}/${platform}/records/${kind ?? 'reservations'}/${tail}`
}

export function lockName(platform) {
  if (!['android', 'ios'].includes(platform)) throw new Error('Invalid lock platform')
  return shared ? `apps/${shared.app}/${platform}/locks/${config.appId}.json` : `${config.appId}.json`
}
