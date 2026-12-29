import { readFileSync } from 'node:fs'
import { env } from 'node:process'

/** Project settings of the calling repository (MOBILE_CONFIG, default .forgejo/mobile.json). */
export const config = JSON.parse(readFileSync(env.MOBILE_CONFIG || '.forgejo/mobile.json', 'utf8'))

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
