import { afterAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claimUpload } from './gcs.mjs'
import { config } from './mobile-config.mjs'
import { acknowledgedOffset, playRequest, sendBundle, upload } from './upload-android-bundle.mjs'

const root = mkdtempSync(join(tmpdir(), 'upload-'))
const aab = join(root, 'source.aab')
writeFileSync(aab, 'fake bundle')
const digest = createHash('sha256').update('fake bundle').digest('hex')
const endpoint = `/upload/androidpublisher/v3/applications/${config.appId}/edits/edit-1/bundles`
const session = (host = 'www.googleapis.com') => ({
  status: 200, headers: { location: `https://${host}${endpoint}?uploadType=resumable&upload_id=abc` }
})
const done = () => ({ status: 201, headers: {}, data: Buffer.from(JSON.stringify({ versionCode: 109, sha256: digest })) })
const noSleep = async () => {}

afterAll(() => rmSync(root, { recursive: true, force: true }))

function run(overrides = {}) {
  const events = []
  const options = {
    verifyMetadata: async path => (expect(readFileSync(path, 'utf8')).toBe('fake bundle'), events.push('metadata')),
    verifyCertificate: async () => events.push('signature'),
    claim: async input => (expect(input).toMatchObject({ digest, platform: 'android' }), events.push('claim')),
    send: async () => (events.push('send'), { versionCode: 109, sha256: digest }),
    ...overrides
  }
  const promise = upload(
    {
      aab, number: '109', environment: 'dev', tool: 'bundletool.jar', cert: 'cert.pem', fingerprint: 'fingerprint',
      editId: 'edit-1', playToken: 'play-token', sourceSha: 'a'.repeat(40), runId: 'run-1', gcsToken: 'gcs-token',
      tempRoot: root
    },
    options
  )
  return { events, promise }
}

test('verifies and uploads the exact bundle without committing', async () => {
  const { events, promise } = run()
  expect(await promise).toEqual({ versionCode: 109, sha256: digest, edit_id: 'edit-1', committed: false })
  expect(events).toEqual(['metadata', 'signature', 'claim', 'send'])
  expect(readdirSync(root)).toEqual(['source.aab'])
})

test('rejects a mismatched response and an uncertain upload', async () => {
  await expect(run({ send: async () => ({ versionCode: 109, sha256: 'wrong' }) }).promise).rejects.toThrow('does not match')
  const send = async () => {
    throw new Error('timeout')
  }
  await expect(run({ send }).promise).rejects.toThrow('uncertain')
})

test('does not claim or send after an invalid signature', async () => {
  const verifyCertificate = async () => {
    throw new Error('bad signature')
  }
  const { events, promise } = run({ verifyCertificate })
  await expect(promise).rejects.toThrow('bad signature')
  expect(events).toEqual(['metadata'])
})

test('streams the file from the confirmed offset', async () => {
  let received = ''
  const server = createServer((request, response) => {
    request.on('data', chunk => (received += chunk))
    request.on('end', () => response.end('{}'))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const transport = (options, callback) => httpRequest({ ...options, host: '127.0.0.1', port }, callback)
  const result = await playRequest('host', '/session', 'PUT', { 'Content-Length': '7' }, { asset: aab, offset: 4, transport })
  server.close()
  expect(result.status).toBe(200)
  expect(received).toBe(' bundle')
})

test('resumes an interrupted upload from the offset Google confirms', async () => {
  const ranges = []
  const request = async (_host, _path, method, headers, { offset } = {}) => {
    ranges.push([headers['Content-Range'], offset])
    if (method === 'POST') return session('androidpublisher.googleapis.com')
    if (ranges.length === 2) throw new Error('timeout')
    if (headers['Content-Range'].startsWith('bytes */')) return { status: 308, headers: { range: 'bytes=0-3' } }
    return done()
  }
  expect((await sendBundle('edit-1', aab, 'token', { request, sleep: noSleep })).sha256).toBe(digest)
  expect(ranges[2][0]).toBe('bytes */11')
  expect(ranges[3]).toEqual(['bytes 4-10/11', 4])
})

test('recovers a completed upload after a lost response', async () => {
  const calls = []
  const request = async (_host, _path, method, headers, { asset } = {}) => {
    calls.push([method, headers['Content-Range']])
    if (method === 'POST') return session()
    if (asset) throw new Error('timeout')
    return done()
  }
  expect((await sendBundle('edit-1', aab, 'token', { request, sleep: noSleep })).versionCode).toBe(109)
  expect(calls).toEqual([['POST', undefined], ['PUT', 'bytes 0-10/11'], ['PUT', 'bytes */11']])
})

test('does not blindly restart an expired session', async () => {
  const calls = []
  const request = async (_host, _path, method) => {
    calls.push(method)
    return method === 'POST' ? session() : { status: 410, headers: {} }
  }
  await expect(sendBundle('edit-1', aab, 'token', { request, sleep: noSleep })).rejects.toThrow('410')
  expect(calls).toEqual(['POST', 'PUT'])
})

test('rejects an untrusted session and a regressing offset', async () => {
  const request = async () => ({ status: 200, headers: { location: 'https://example.com/steal?upload_id=abc' } })
  await expect(sendBundle('edit-1', aab, 'token', { request, sleep: noSleep })).rejects.toThrow('session endpoint')
  expect(() => acknowledgedOffset({ range: 'bytes=0-1' }, 11, 4)).toThrow('inconsistent')
})

test('the Android marker uses the Android reservation and its own prefix', async () => {
  const urls = []
  const request = async (url, _token, { body } = {}) => {
    urls.push(url)
    if (!body) return { platform: 'android', environment: 'dev', sourceSha: 'a'.repeat(40), runId: 'run-1' }
    return { name: 'android-upload-attempts/109.json', generation: '1' }
  }
  await claimUpload(
    { number: '109', environment: 'dev', sourceSha: 'a'.repeat(40), runId: 'run-1', digest, token: 't', platform: 'android' },
    { request }
  )
  expect(urls[0]).toContain('android%2F109.json')
  expect(urls[1]).toContain('android-upload-attempts%2F109.json')
  expect(urls[1]).toContain('ifGenerationMatch=0')
})
