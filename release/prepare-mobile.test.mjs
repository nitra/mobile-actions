import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareMobile } from './prepare-mobile.mjs'

const roots = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/**
 * Create a disposable Capacitor configuration.
 * @param {object} overrides Fields that should differ from the normal configuration.
 * @returns {Promise<string>} Temporary project directory.
 */
async function fixture(overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mobile-mobile-'))
  roots.push(root)
  const config = {
    appId: 'com.example.app',
    webDir: 'dist',
    server: { url: 'https://old.example', cleartext: false },
    ...overrides
  }
  await writeFile(join(root, 'capacitor.config.json'), JSON.stringify(config))
  return root
}

test.each([
  ['dev', 'https://dev.example.com/app'],
  ['ua', 'https://example.com/app']
])('prepares %s configuration and web stub', async (environment, url) => {
  const root = await fixture()
  await prepareMobile(root, environment)
  const config = JSON.parse(await readFile(join(root, 'capacitor.config.json'), 'utf8'))
  expect(config.appId).toBe('com.example.app')
  expect(config.server).toEqual({ url, cleartext: false })
  expect(await readFile(join(root, 'dist', 'index.html'), 'utf8')).toBe('')
})

test('rejects unknown environments before modifying the configuration', async () => {
  const root = await fixture()
  const before = await readFile(join(root, 'capacitor.config.json'), 'utf8')
  await expect(prepareMobile(root, 'production')).rejects.toThrow('MOBILE_MOBILE_ENV')
  expect(await readFile(join(root, 'capacitor.config.json'), 'utf8')).toBe(before)
})

test.each([{ appId: 'cloud.other.app' }, { webDir: '../other' }])(
  'rejects unexpected native configuration',
  async overrides => {
    const root = await fixture(overrides)
    await expect(prepareMobile(root, 'ua')).rejects.toThrow('Unexpected Capacitor')
  }
)
