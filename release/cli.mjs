import { isDeepStrictEqual, parseArgs } from 'node:util'

export const TOKEN_PATTERN = /^\S+$/
export const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
export const DIGEST_PATTERN = /^[0-9a-f]{64}$/
export const RUN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
export const EDIT_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/
export const POSITIVE_PATTERN = /^[1-9]\d*$/

/** Variables a signing or inspection tool must never inherit. */
export const RELEASE_SECRETS = [
  'MOBILE_PLAY_ACCESS_TOKEN',
  'MOBILE_GCS_ACCESS_TOKEN',
  'MOBILE_RELEASE_ACCESS_TOKEN',
  'INFISICAL_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_URL'
]

export const same = isDeepStrictEqual

/** True when value is a string that fully matches the anchored pattern. */
export function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value)
}

export function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function withoutSecrets(environment, names = RELEASE_SECRETS) {
  const result = { ...environment }
  for (const name of names) delete result[name]
  return result
}

/** JSON with sorted object keys, so output stays stable between runs. */
export function sortedJson(value) {
  return JSON.stringify(value, (_key, item) =>
    isObject(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item
  )
}

/** Parse `--name value` options (all required) and an exact number of positionals. */
export function cliArgs(names, positionalCount = 0, args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args,
    options: Object.fromEntries(names.map(name => [name, { type: 'string' }])),
    allowPositionals: positionalCount > 0
  })
  const missing = names.filter(name => values[name] === undefined).map(name => `--${name}`)
  if (missing.length > 0) throw new Error(`Missing arguments: ${missing.join(', ')}`)
  if (positionals.length !== positionalCount) throw new Error(`Expected ${positionalCount} positional argument(s)`)
  return { values, positionals }
}

/** Run a CLI entry point; a returned number becomes the exit code. */
export async function runCli(label, main) {
  try {
    const code = await main()
    if (typeof code === 'number') process.exitCode = code
  } catch (error) {
    console.error(`${label} failed: ${error.message}`)
    process.exitCode = 1
  }
}
