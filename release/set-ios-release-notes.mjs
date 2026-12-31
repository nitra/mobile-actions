#!/usr/bin/env node
/** Set the agreed App release notes on existing iOS version localizations. */
import { cliArgs, runCli, same, sortedJson } from './cli.mjs'
import { resourceId } from './inspect-ios-build.mjs'
import { isMain } from './is-main.mjs'
import { API, getJson } from './ios-store-floor.mjs'
import { config } from './mobile-config.mjs'
import { mutate, preflight, releaseNotesMatch, requireIosLock, submissions, versionLocalizations } from './submit-ios-review.mjs'

const NOTES = config.releaseNotes

/** Apply the approved text idempotently; do not create or submit a version. */
export async function updateNotes(number, token, { fetch = getJson, send = mutate } = {}) {
  const target = await preflight(number, token, fetch)
  const { appId, versionId } = target
  const before = await versionLocalizations(versionId, token, fetch)
  const summary = values => ({
    version_id: versionId,
    locales: [...values.values()].map(value => value.locale).sort(),
    release_notes_verified: true,
    all_metadata_verified: false
  })
  if (releaseNotesMatch(versionId, before)) return summary(before)
  if (config.apple?.draftMigration?.id === versionId) throw new Error('Configured draft release notes changed; reconcile before submission')
  const data = (await fetch(`${API}/v1/appStoreVersions/${versionId}?fields%5BappStoreVersions%5D=appVersionState`, token))?.data
  if (resourceId(data) !== versionId || !['PREPARE_FOR_SUBMISSION', 'READY_FOR_REVIEW'].includes(data.attributes?.appVersionState)) {
    throw new Error('App Store version is not editable')
  }
  if ((await submissions(appId, token, fetch)).length > 0) throw new Error('Existing active review submission requires reconciliation')
  for (const [id, value] of before) {
    if (value.whatsNew === NOTES) continue
    const body = { data: { type: 'appStoreVersionLocalizations', id, attributes: { whatsNew: NOTES } } }
    await send(`/v1/appStoreVersionLocalizations/${id}`, token, body, 'PATCH')
  }
  if (!same(await preflight(number, token, fetch), target)) {
    throw new Error('App Store version changed while setting release notes')
  }
  const after = await versionLocalizations(versionId, token, fetch)
  if (
    after.size !== before.size ||
    [...before].some(([id, value]) => after.get(id)?.locale !== value.locale || after.get(id).whatsNew !== NOTES)
  ) {
    throw new Error('App Store release notes could not be verified')
  }
  return summary(after)
}

if (isMain(import.meta.url)) {
  await runCli('App iOS release notes', async () => {
    requireIosLock(process.env)
    const { values } = cliArgs(['build-number'])
    console.log(sortedJson(await updateNotes(values['build-number'], process.env.MOBILE_ASC_TOKEN)))
  })
}
