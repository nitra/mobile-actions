#!/usr/bin/env node
/** Upload a verified App AAB once to an existing Play edit, without committing it. */
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { EDIT_ID_PATTERN, matches, runCli, sortedJson, TOKEN_PATTERN } from './cli.mjs'
import { claimUpload } from './gcs.mjs'
import { isMain } from './is-main.mjs'
import { config } from './mobile-config.mjs'
import { verifyAab } from './verify-android-aab.mjs'
import { verifySignature } from './verify-android-signature.mjs'

export const HOST = 'androidpublisher.googleapis.com'

/** Send one request without redirecting credentials; stream the file from offset. */
export function playRequest(host, path, method, headers, { asset, offset = 0, transport = httpsRequest } = {}) {
  return new Promise((resolve, reject) => {
    const request = transport({ host, path, method, headers }, response => {
      const chunks = []
      let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > 1024 * 1024) request.destroy(new Error('Play upload response exceeded limit'))
        else chunks.push(chunk)
      })
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, data: Buffer.concat(chunks) }))
    })
    request.setTimeout(180_000, () => request.destroy(new Error('Play upload timed out')))
    request.on('error', reject)
    if (!asset) return request.end()
    const body = createReadStream(asset, { start: offset })
    body.on('error', error => request.destroy(error))
    body.pipe(request)
  })
}

/** Accept only the documented Google hosts and the exact App edit endpoint. */
export function sessionLocation(location, expectedPath) {
  if (typeof location !== 'string' || location.length > 4096 || /[\r\n]/.test(location)) {
    throw new Error('Invalid Play upload session')
  }
  const url = URL.canParse(location) ? new URL(location) : null
  const ids = url?.searchParams.getAll('upload_id') ?? []
  if (
    url?.protocol !== 'https:' ||
    !['androidpublisher.googleapis.com', 'www.googleapis.com'].includes(url.host) ||
    url.username ||
    url.password ||
    url.pathname !== expectedPath ||
    url.hash ||
    ids.length !== 1 ||
    !ids[0] ||
    ids[0].length > 1024
  ) {
    throw new Error('Unexpected Play upload session endpoint')
  }
  return { host: url.host, path: url.pathname + url.search }
}

export function acknowledgedOffset(headers, total, previous) {
  let offset = 0
  if (headers.range !== undefined) {
    const match = /^bytes=0-(\d+)$/.exec(headers.range)
    if (!match) throw new Error('Invalid Play upload range')
    offset = Number(match[1]) + 1
  }
  if (offset < previous || offset > total) throw new Error('Play upload range is inconsistent')
  return offset
}

/** Resume interrupted uploads by querying the same bounded Google session. */
export async function sendBundle(editId, asset, token, { request = playRequest, sleep = seconds => delay(seconds * 1000) } = {}) {
  const total = statSync(asset).size
  if (total < 1) throw new Error('Empty Android bundle')
  const endpoint = `/upload/androidpublisher/v3/applications/${config.appId}/edits/${editId}/bundles`
  const common = { Authorization: `Bearer ${token}` }
  const initHeaders = {
    ...common,
    'Content-Length': '0',
    'X-Upload-Content-Type': 'application/octet-stream',
    'X-Upload-Content-Length': String(total)
  }
  const send = async (...args) => {
    try {
      return await request(...args)
    } catch {
      return { status: 503, headers: {}, data: Buffer.alloc(0) }
    }
  }
  let started
  for (let attempt = 0; attempt < 4; attempt++) {
    started = await send(HOST, `${endpoint}?uploadType=resumable`, 'POST', initHeaders)
    if (started.status === 200) break
    if (started.status < 500 || attempt === 3) throw new Error(`Play upload session could not be started (${started.status})`)
    await sleep(Math.min(2 ** attempt, 8))
  }
  const { host, path } = sessionLocation(started.headers.location, endpoint)
  let offset = 0
  let needStatus = false
  let failures = 0
  for (let step = 0; step < 100; step++) {
    const sending = !needStatus && offset < total
    const headers = sending
      ? {
          ...common,
          'Content-Length': String(total - offset),
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes ${offset}-${total - 1}/${total}`
        }
      : { ...common, 'Content-Length': '0', 'Content-Range': `bytes */${total}` }
    const response = await send(host, path, 'PUT', headers, { asset: sending ? asset : undefined, offset })
    const { status } = response
    if (status === 200 || status === 201) return JSON.parse(response.data.toString('utf8'))
    if (status === 308) {
      const next = acknowledgedOffset(response.headers, total, offset)
      failures = next === offset ? failures + 1 : 0
      offset = next
      needStatus = offset === total
    } else if (status >= 500 && status <= 599) {
      failures++
      needStatus = true
    } else {
      throw new Error(`Play upload session returned HTTP ${status}; inspect edit before retry`)
    }
    if (failures > 6) throw new Error('Play upload session made no progress; inspect edit before retry')
    if (failures) await sleep(Math.min(2 ** (failures - 1), 30))
  }
  throw new Error('Play upload exceeded recovery limit; inspect edit before retry')
}

async function fileDigest(path) {
  const hash = createHash('sha256')
  for await (const block of createReadStream(path)) hash.update(block)
  return hash.digest('hex')
}

/** Validate the exact bundle, reserve its upload attempt and verify Google's response. */
export async function upload(
  { aab, number, environment, tool, cert, fingerprint, editId, playToken, sourceSha, runId, gcsToken, tempRoot },
  { verifyMetadata = verifyAab, verifyCertificate = verifySignature, claim = claimUpload, send = sendBundle } = {}
) {
  if (!matches(EDIT_ID_PATTERN, editId) || !matches(TOKEN_PATTERN, playToken) || !tempRoot || !existsSync(tempRoot)) {
    throw new Error('Invalid Play edit, token or runner directory')
  }
  const source = statSync(aab, { throwIfNoEntry: false })
  if (!source?.isFile() || source.size > 2 * 1024 * 1024 * 1024) throw new Error('Invalid Android bundle')
  const directory = mkdtempSync(join(tempRoot, 'mobile-android-upload-'))
  try {
    const asset = join(directory, 'App.aab')
    copyFileSync(aab, asset)
    chmodSync(asset, 0o600)
    const digest = await fileDigest(asset)
    await verifyMetadata(asset, environment, number, tool)
    await verifyCertificate(asset, cert, fingerprint)
    await claim({ number, environment, sourceSha, runId, digest, token: gcsToken, platform: 'android' })
    let result
    try {
      result = await send(editId, asset, playToken)
    } catch {
      throw new Error('Play upload result may be uncertain; inspect edit before retry')
    }
    if (result?.versionCode !== Number(number) || result.sha256 !== digest) {
      throw new Error('Play upload response does not match the bundle; inspect edit before retry')
    }
    return { versionCode: Number(number), sha256: digest, edit_id: editId, committed: false }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

if (isMain(import.meta.url)) {
  await runCli('App Android upload', async () => {
    const names = ['build-number', 'environment', 'bundletool', 'certificate', 'certificate-sha256', 'edit-id']
    const { values, positionals } = parseArgs({
      options: Object.fromEntries(names.map(name => [name, { type: 'string' }])),
      allowPositionals: true
    })
    if (positionals.length !== 1 || names.some(name => !values[name])) {
      throw new Error(`Usage: <aab> ${names.map(name => `--${name} <value>`).join(' ')}`)
    }
    const env = process.env
    const result = await upload({
      aab: positionals[0],
      number: values['build-number'],
      environment: values.environment,
      tool: values.bundletool,
      cert: values.certificate,
      fingerprint: values['certificate-sha256'],
      editId: values['edit-id'],
      playToken: env.MOBILE_PLAY_ACCESS_TOKEN,
      sourceSha: env.MOBILE_SOURCE_SHA,
      runId: env.MOBILE_RUN_ID,
      gcsToken: env.MOBILE_GCS_ACCESS_TOKEN,
      tempRoot: env.RUNNER_TEMP
    })
    console.log(sortedJson(result))
  })
}
