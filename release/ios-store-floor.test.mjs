import { expect, test } from 'bun:test'
import { API, BUNDLE_ID, findAppId, nextFloor, pages } from './ios-store-floor.mjs'

const fetcher = ({ builds = [], uploads = [] } = {}) => async url => {
  const { pathname } = new URL(url)
  let data
  if (pathname === '/v1/apps') data = [{ id: '123', attributes: { bundleId: BUNDLE_ID } }]
  else if (pathname.endsWith('/builds')) data = builds.map(version => ({ attributes: { version } }))
  else data = uploads.map(cfBundleVersion => ({ attributes: { cfBundleVersion } }))
  return { data, links: {} }
}

test('the floor includes pending uploads and legacy builds', async () => {
  expect(await nextFloor('t', fetcher({ builds: ['10101'], uploads: ['10108'] }))).toBe(109)
  expect(await nextFloor('t', fetcher({ builds: ['77', '10101'], uploads: ['8'] }))).toBe(102)
  expect(await nextFloor('t', fetcher({ builds: ['8', '77', '100'] }))).toBe(1)
})

test('rejects an unknown build format or an empty history', async () => {
  for (const [builds, uploads] of [
    [[], []], [['1.2.3'], []], [['10101'], ['invalid']], [['10101'], ['102100000000']],
    [['10101'], ['001']], [['10101'], ['1000']], [['0'], []]
  ]) {
    await expect(nextFloor('t', fetcher({ builds, uploads }))).rejects.toThrow()
  }
})

test('paginates without following external or repeated links', async () => {
  const path = '/v1/apps/123/builds'
  const second = `${API}${path}?cursor=2`
  let calls = 0
  const fetch = async () => (++calls === 1 ? { data: [1], links: { next: second } } : { data: [2], links: {} })
  expect(await pages(path, 't', fetch)).toEqual([1, 2])
  for (const next of ['https://other.example/v1/apps/123/builds', second, '']) {
    await expect(pages(path, 't', async () => ({ data: [], links: { next } }))).rejects.toThrow()
  }
})

test('rejects a wrong app identity or a bad response', async () => {
  for (const data of [[], [{ id: '123', attributes: { bundleId: 'other' } }]]) {
    await expect(nextFloor('t', async () => ({ data, links: {} }))).rejects.toThrow()
  }
  await expect(nextFloor('t', async () => ({ data: [] }))).rejects.toThrow()
})

test('selects the exact bundle ID when Apple returns a similarly named app', async () => {
  const app = { id: '123', attributes: { bundleId: BUNDLE_ID } }
  const similar = { id: '456', attributes: { bundleId: `${BUNDLE_ID}.dev` } }
  expect(await findAppId('t', async () => ({ data: [similar, app], links: {} }))).toBe('123')
  await expect(findAppId('t', async () => ({ data: [app, app], links: {} }))).rejects.toThrow()
})
