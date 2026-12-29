import { test, expect } from 'bun:test'
import { Buffer } from 'node:buffer'
import { generateKeyPairSync, verify } from 'node:crypto'
import { main, makeToken, readCredentials } from './ios-app-store-auth.mjs'

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const credentials = {
  issuer_id: '57246542-96fe-1a63-e053-0824d011072a',
  key_id: '2X9R4HXF34',
  private_key_p8: privateKey.export({ type: 'pkcs8', format: 'pem' })
}

test('creates a short lived Apple JWT with a verifiable ES256 signature', () => {
  const [header, payload, signature] = makeToken(credentials, 1000).split('.')
  expect(JSON.parse(Buffer.from(header, 'base64url'))).toEqual({ alg: 'ES256', kid: credentials.key_id, typ: 'JWT' })
  expect(JSON.parse(Buffer.from(payload, 'base64url'))).toEqual({
    iss: credentials.issuer_id,
    iat: 1000,
    exp: 1600,
    aud: 'appstoreconnect-v1'
  })
  expect(
    verify(
      'sha256',
      Buffer.from(`${header}.${payload}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url')
    )
  ).toBe(true)
})

test('rejects invalid credentials and non-P-256 keys', () => {
  expect(() => makeToken({ ...credentials, key_id: 'bad' })).toThrow()
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' })
  expect(() => makeToken({ ...credentials, private_key_p8: rsa })).toThrow()
})

test('reads credentials only from the supplied secret and rejects malformed input', () => {
  expect(readCredentials({ APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials) })).toEqual(credentials)
  expect(() => readCredentials({})).toThrow('Invalid secret payload')
  expect(() => readCredentials({ APP_STORE_CONNECT_API_JSON: 'not-json' })).toThrow('Invalid secret payload')
})

test('passes only the Apple token to the inspector and fails on inspector error', async () => {
  let checked = false
  await main(
    {
      APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials),
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-token',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'oidc-url'
    },
    (_cmd, _args, options) => {
      expect(options.env.APP_STORE_CONNECT_API_JSON).toBeUndefined()
      expect(options.env.INFISICAL_TOKEN).toBeUndefined()
      expect(options.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined()
      expect(options.env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined()
      expect(options.env.MOBILE_ASC_TOKEN.split('.')).toHaveLength(3)
      checked = true
      return { status: 0 }
    }
  )
  expect(checked).toBe(true)
  expect(() => main({ APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials) }, () => ({ status: 1 }))).toThrow()
})

test('routes only validated build inspections to the iOS inspector', async () => {
  await main(
    { APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials) },
    (_cmd, args) => {
      expect(args[0]).toEndWith('/inspect-ios-build.mjs')
      expect(args.slice(1)).toEqual(['--environment', 'dev', '--build-version', '10109'])
      return { status: 0 }
    },
    ['dev', '10109']
  )
  expect(() => main({}, () => ({ status: 0 }), ['ua', '../invalid'])).toThrow()
})

test('routes TestFlight assignment only to the named dev group operation', async () => {
  await main(
    { APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials) },
    (_cmd, args) => {
      expect(args[0]).toEndWith('/assign-ios-testflight.mjs')
      expect(args.slice(1)).toEqual(['--build-version', '10109'])
      return { status: 0 }
    },
    ['assign-dev', '10109']
  )
})

test('routes processing inspection to the exact Example build', async () => {
  await main(
    { APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials) },
    (_cmd, args) => {
      expect(args[0]).toEndWith('/inspect-ios-processing.mjs')
      expect(args.slice(1)).toEqual(['--build-version', '10109'])
      return { status: 0 }
    },
    ['processing', '10109']
  )
})

test('routes delivery receipt with the exact build and digest', async () => {
  await main(
    { APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials) },
    (_cmd, args) => {
      expect(args[0]).toEndWith('/record-ios-delivery.mjs')
      expect(args.slice(1)).toEqual(['--environment', 'dev', '--build-number', '109', '--ipa-sha256', 'a'.repeat(64)])
      return { status: 0 }
    },
    ['record-dev', '109', 'a'.repeat(64)]
  )
})

test('passes the Apple private key to the uploader only through stdin', async () => {
  await main(
    { APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials), MOBILE_GCS_ACCESS_TOKEN: 'gcs-secret' },
    (_cmd, args, options) => {
      expect(args[0]).toEndWith('/upload-ios-ipa.mjs')
      expect(args.slice(1)).toEqual(['/workspace/App.ipa', '--environment', 'ua', '--build-number', '109'])
      expect(options.stdio).toEqual(['pipe', 'inherit', 'inherit'])
      expect(JSON.parse(options.input).private_key_p8).toBe(credentials.private_key_p8)
      expect(options.env.MOBILE_ASC_TOKEN).toBeUndefined()
      expect(options.env.APP_STORE_CONNECT_API_JSON).toBeUndefined()
      expect(options.env.INFISICAL_TOKEN).toBeUndefined()
      return { status: 0 }
    },
    ['upload-ua', '109', '/workspace/App.ipa']
  )
})

test('routes only a valid production build and digest to review submission', async () => {
  await main(
    { APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials), MOBILE_GCS_ACCESS_TOKEN: 'gcs-secret' },
    (_cmd, args, options) => {
      expect(args[0]).toEndWith('/submit-ios-review.mjs')
      expect(args.slice(1)).toEqual(['--build-number', '109', '--ipa-sha256', 'a'.repeat(64)])
      expect(options.env.MOBILE_ASC_TOKEN.split('.')).toHaveLength(3)
      expect(options.env.APP_STORE_CONNECT_API_JSON).toBeUndefined()
      expect(options.env.INFISICAL_TOKEN).toBeUndefined()
      return { status: 0 }
    },
    ['submit-ua', '109', 'a'.repeat(64)]
  )
  expect(() => main({}, () => ({ status: 0 }), ['submit-ua', '109', 'invalid'])).toThrow()
})

test('routes production version preparation with the verified IPA digest', async () => {
  await main(
    { APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials), MOBILE_GCS_ACCESS_TOKEN: 'gcs-secret' },
    (_cmd, args, options) => {
      expect(args[0]).toEndWith('/prepare-ios-version.mjs')
      expect(args.slice(1)).toEqual(['--build-number', '109', '--ipa-sha256', 'a'.repeat(64)])
      expect(options.env.MOBILE_ASC_TOKEN.split('.')).toHaveLength(3)
      return { status: 0 }
    },
    ['prepare-ua', '109', 'a'.repeat(64)]
  )
})

test('routes approved release notes only for a valid production build number', async () => {
  await main(
    { APP_STORE_CONNECT_API_JSON: JSON.stringify(credentials) },
    (_cmd, args) => {
      expect(args[0]).toEndWith('/set-ios-release-notes.mjs')
      expect(args.slice(1)).toEqual(['--build-number', '109'])
      return { status: 0 }
    },
    ['notes-ua', '109']
  )
  expect(() => main({}, () => ({ status: 0 }), ['notes-ua', '0'])).toThrow()
})
