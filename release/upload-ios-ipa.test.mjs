import { afterAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claimUpload } from './gcs.mjs'
import { recordUpload, uploadIpa } from './upload-ios-ipa.mjs'

const root = mkdtempSync(join(tmpdir(), 'ios-upload-'))
const ipa = join(root, 'source.ipa')
writeFileSync(ipa, 'fake ipa')
const digest = createHash('sha256').update('fake ipa').digest('hex')
const sha = 'a'.repeat(40)
const credentials = {
  issuer_id: '57246542-96fe-1a63-e053-0824d011072a',
  key_id: '2X9R4HXF34',
  private_key_p8: '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n'
}

afterAll(() => rmSync(root, { recursive: true, force: true }))

function upload(overrides = {}) {
  const events = []
  const altool = (command, args, { cwd, env }) => {
    events.push(args.includes('--validate-app') ? 'validate' : 'upload')
    const key = join(cwd, 'private_keys', 'AuthKey_2X9R4HXF34.p8')
    expect(readFileSync(key, 'utf8')).toBe(credentials.private_key_p8)
    expect(statSync(key).mode & 0o777).toBe(0o600)
    expect(env.MOBILE_GCS_ACCESS_TOKEN).toBeUndefined()
    expect(env.MOBILE_ASC_TOKEN).toBeUndefined()
    expect(env.API_PRIVATE_KEYS_DIR).toBe(join(cwd, 'private_keys'))
    expect([command, args[0]]).toEqual(['xcrun', 'altool'])
    expect(args).not.toContain(credentials.private_key_p8)
  }
  const promise = uploadIpa(
    { ipa, number: '109', environment: 'dev', certSha: 'fingerprint', sourceSha: sha, runId: 'run-1', token: 'gcs-token', credentials, tempRoot: root },
    {
      verifyMetadata: () => events.push('metadata'),
      verifySignature: () => events.push('signature'),
      claim: input => (expect(input).toMatchObject({ number: '109', digest, platform: 'ios' }), events.push('claim')),
      complete: input => (expect(input).toMatchObject({ number: '109', digest }), events.push('complete')),
      run: altool,
      ...overrides
    }
  )
  return { events, promise, altool }
}

const fail = message => () => {
  throw new Error(message)
}
const leftovers = () => readdirSync(root).filter(name => name !== 'source.ipa')

test('verifies before claiming and removes the private key', async () => {
  const { events, promise } = upload()
  expect(await promise).toBe(digest)
  expect(events).toEqual(['metadata', 'signature', 'validate', 'claim', 'upload', 'complete'])
  expect(leftovers()).toEqual([])
})

test('a failed check or Apple validation consumes no attempt', async () => {
  const unsigned = upload({ verifySignature: fail('bad signature') })
  await expect(unsigned.promise).rejects.toThrow('bad signature')
  expect(unsigned.events).toEqual(['metadata'])
  const invalid = upload({ run: fail('altool') })
  await expect(invalid.promise).rejects.toThrow('validation')
  expect(invalid.events).toEqual(['metadata', 'signature'])
  expect(leftovers()).toEqual([])
})

test('a failed upload is reported as uncertain and not completed', async () => {
  const run = (_command, args) => {
    if (args.includes('--upload-app')) throw new Error('timeout')
  }
  const { events, promise } = upload({ run })
  await expect(promise).rejects.toThrow('uncertain')
  expect(events).toEqual(['metadata', 'signature', 'claim'])
  expect(leftovers()).toEqual([])
})

test('a failed completion receipt does not repeat the upload', async () => {
  const { events, promise } = upload({ complete: fail('receipt uncertain') })
  await expect(promise).rejects.toThrow('receipt uncertain')
  expect(events).toEqual(['metadata', 'signature', 'validate', 'claim', 'upload'])
})

test('claim and completion are atomic and carry the exact identity', async () => {
  const expected = { platform: 'ios', environment: 'dev', sourceSha: sha, runId: 'run-1' }
  const requests = []
  const request = async (url, _token, { body } = {}) => {
    requests.push([url, body])
    return body ? { name: new URL(url).searchParams.get('name'), generation: '1' } : expected
  }
  const identity = { number: '109', environment: 'dev', sourceSha: sha, runId: 'run-1', digest: 'b'.repeat(64), token: 't' }
  await claimUpload({ ...identity, platform: 'ios' }, { request })
  await recordUpload(identity, { request })
  expect(requests[1][0]).toContain('ifGenerationMatch=0')
  expect(requests[2][0]).toContain('ios-upload-complete%2F109.json')
  expect(requests[2][0]).toContain('ifGenerationMatch=0')
  expect(JSON.parse(requests[2][1])).toEqual({ ...expected, artifactSha256: 'b'.repeat(64) })
  await expect(claimUpload({ ...identity, environment: 'ua', platform: 'ios' }, { request })).rejects.toThrow('reservation')
})
