#!/usr/bin/env node
/** Read the current App Play edit and calculate a conservative bootstrap floor. */
import { matches, POSITIVE_PATTERN, runCli, sortedJson, TOKEN_PATTERN } from './cli.mjs'
import { validateEdit } from './commit-play-edit.mjs'
import { inspectEdit, MAX_VERSION, TRACKS } from './inspect-play-edit.mjs'
import { isMain } from './is-main.mjs'
import { createEdit } from './release-play-bundle.mjs'
import { config } from './mobile-config.mjs'

const BOOTSTRAP_FLOOR = config.play?.bootstrapFloor ?? 109

/** Confirm the target track and return a floor from the observed edit and Console inventory. */
export async function inspect(token, generation, environment, { create = createEdit, read = inspectEdit, validate = validateEdit } = {}) {
  if (!matches(TOKEN_PATTERN, token) || !matches(POSITIVE_PATTERN, generation)) {
    throw new Error('Missing Play access token or app lock')
  }
  if (!Object.hasOwn(TRACKS, environment)) throw new Error('Invalid App Play environment')
  const track = TRACKS[environment]
  const editId = await create(token)
  const snapshot = await read(editId, token)
  const codes = snapshot?.current_version_codes
  if (!Array.isArray(codes) || codes.some(code => !Number.isInteger(code) || code < 1 || code > MAX_VERSION)) {
    throw new Error('Invalid current Play version codes')
  }
  if (!Array.isArray(snapshot.tracks) || !snapshot.tracks.some(item => item?.track === track)) {
    throw new Error(`App Play edit does not contain target track ${track}`)
  }
  if (environment === 'ua') await validate(editId, token)
  const floor = Math.max(BOOTSTRAP_FLOOR, Math.max(0, ...codes) + 1)
  if (floor > MAX_VERSION) throw new Error('No Android version codes remain')
  return { floor, edit_id: editId, complete_store_history_verified: false }
}

if (isMain(import.meta.url)) {
  await runCli('App Play floor inspection', async () => {
    const env = process.env
    const result = await inspect(env.MOBILE_PLAY_ACCESS_TOKEN, env.MOBILE_PLAY_LOCK_GENERATION, env.MOBILE_ENV)
    console.log(sortedJson(result))
  })
}
