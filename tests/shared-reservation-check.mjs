import { reserveBuildNumber } from '../release/reserve-build-number.mjs'
import { strict as assert } from 'node:assert'

const objects = new Map()
const fetchFn = (url, options) => {
  assert.match(url.pathname, /\/b\/example-shared-release\/o$/)
  const prefix = url.searchParams.get('prefix')
  if (options.method !== 'POST') return Response.json({ items: [...objects.keys()].filter(name => name.startsWith(prefix)).map(name => ({ name })) })
  const name = url.searchParams.get('name')
  assert.equal(url.searchParams.get('ifGenerationMatch'), '0')
  if (objects.has(name)) return new Response(null, { status: 412 })
  objects.set(name, JSON.parse(options.body))
  return Response.json({ name, generation: '1' })
}
const common = { environment: 'dev', sourceSha: 'a'.repeat(40), runId: 'run-1', floor: '109', token: 'token', fetchFn }
assert.equal(await reserveBuildNumber({ ...common, platform: 'android' }), 109)
assert.equal(await reserveBuildNumber({ ...common, platform: 'android' }), 110)
assert.equal(await reserveBuildNumber({ ...common, platform: 'ios' }), 109)
assert.deepEqual([...objects.keys()], [
  'apps/example/android/records/reservations/109.json',
  'apps/example/android/records/reservations/110.json',
  'apps/example/ios/records/reservations/109.json'
])
