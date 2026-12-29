#!/usr/bin/env node
/** Check the durable receipt for one exact App iOS upload. */
import { runCli, sortedJson } from './cli.mjs'
import { isMain } from './is-main.mjs'
import { receipt } from './record-ios-delivery.mjs'

if (isMain(import.meta.url)) {
  await runCli('App iOS delivery receipt check', async () => {
    const env = process.env
    const complete = await receipt({
      number: env.CI_BUILD_NUMBER,
      environment: env.MOBILE_ENV,
      digest: env.MOBILE_IPA_SHA256,
      sourceSha: env.MOBILE_SOURCE_SHA,
      runId: env.MOBILE_RUN_ID,
      gcsToken: env.MOBILE_GCS_ACCESS_TOKEN
    })
    console.log(sortedJson({ complete }))
  })
}
