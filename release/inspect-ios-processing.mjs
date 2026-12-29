#!/usr/bin/env node
/** Read App iOS upload and build processing state without changing the store. */
import { cliArgs, runCli, sortedJson } from './cli.mjs'
import { isMain } from './is-main.mjs'
import { findAppId, getJson, numberFromBuild, pages } from './ios-store-floor.mjs'

/** Classify one App build as waiting, ready, or failed for release orchestration. */
export async function inspectProcessing(version, token, { fetch = getJson } = {}) {
  numberFromBuild(version)
  if (typeof token !== 'string' || !token || /[\r\n]/.test(token)) throw new Error('Missing App Store Connect token')
  const appId = await findAppId(token, fetch)
  const builds = (await pages(`/v1/apps/${appId}/builds?fields%5Bbuilds%5D=version,processingState,expired&limit=200`, token, fetch))
    .filter(item => item?.attributes?.version === version)
  const uploads = (await pages(`/v1/apps/${appId}/buildUploads?fields%5BbuildUploads%5D=cfBundleVersion,state,platform&limit=200`, token, fetch))
    .filter(item => item?.attributes?.cfBundleVersion === version && item.attributes.platform === 'IOS')
  if (builds.length > 1 || uploads.length > 1) throw new Error('Ambiguous App build or upload; reconcile before continuing')
  let uploadState = null
  if (uploads.length > 0) {
    uploadState = uploads[0].attributes.state?.state ?? null
    if (!['AWAITING_UPLOAD', 'PROCESSING', 'FAILED', 'COMPLETE'].includes(uploadState)) {
      throw new Error('Invalid Apple upload state')
    }
  }
  let buildState = null
  if (builds.length > 0) {
    const { processingState, expired } = builds[0].attributes
    if (!['PROCESSING', 'FAILED', 'INVALID', 'VALID'].includes(processingState) || typeof expired !== 'boolean') {
      throw new Error('Invalid Apple build state')
    }
    if (expired) throw new Error('App build is expired')
    buildState = processingState
  }
  let status = 'WAITING'
  if (uploadState === 'FAILED' || ['FAILED', 'INVALID'].includes(buildState)) status = 'FAILED'
  else if (buildState === 'VALID' && [null, 'COMPLETE'].includes(uploadState)) status = 'READY'
  return { version, status, upload_state: uploadState, build_state: buildState }
}

if (isMain(import.meta.url)) {
  await runCli('App iOS processing inspection', async () => {
    const { values } = cliArgs(['build-version'])
    console.log(sortedJson(await inspectProcessing(values['build-version'], process.env.MOBILE_ASC_TOKEN)))
  })
}
