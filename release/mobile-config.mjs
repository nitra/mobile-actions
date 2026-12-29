import { readFileSync } from 'node:fs'
import { env } from 'node:process'

/** Project settings of the calling repository (MOBILE_CONFIG, default .forgejo/mobile.json). */
export const config = JSON.parse(readFileSync(env.MOBILE_CONFIG || '.forgejo/mobile.json', 'utf8'))
