import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cwd, env } from 'node:process'
import { config as project } from './mobile-config.mjs'
import { isMain } from './is-main.mjs'

// Both environments share the app ID and use their own hosted URL.
const urls = project.serverUrls

/**
 * Prepare the Capacitor web configuration in an isolated CI checkout.
 * @param {string} root Directory containing capacitor.config.json.
 * @param {string} environment Mobile deployment environment.
 * @returns {Promise<void>} Resolves after the configuration and web stub are written.
 */
export async function prepareMobile(root, environment) {
  if (!Object.hasOwn(urls, environment)) throw new Error('MOBILE_ENV must be dev or ua')

  const file = join(root, 'capacitor.config.json')
  const config = JSON.parse(await readFile(file, 'utf8'))
  if (config.appId !== project.appId) throw new Error('Unexpected Capacitor appId')
  if (config.webDir !== 'dist') throw new Error('Unexpected Capacitor webDir')

  config.server = { ...config.server, url: urls[environment] }
  await mkdir(join(root, 'dist'), { recursive: true })
  await writeFile(join(root, 'dist', 'index.html'), '')
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`)
}

if (isMain(import.meta.url)) {
  await prepareMobile(cwd(), env.MOBILE_ENV)
}
