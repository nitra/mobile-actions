#!/usr/bin/env node
/** Assign an exact processed App build to internal TestFlight group and verify the result. */
import { cliArgs, runCli, sortedJson } from './cli.mjs'
import { inspectBuild } from './inspect-ios-build.mjs'
import { isMain } from './is-main.mjs'
import { API } from './ios-store-floor.mjs'

class RejectedAssignment extends Error {}

/** Send one request without redirecting the bearer token. */
async function addGroup(buildId, groupId, token) {
  const response = await fetch(`${API}/v1/builds/${buildId}/relationships/betaGroups`, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ data: [{ type: 'betaGroups', id: groupId }] })
  })
  if (!response.ok) throw new RejectedAssignment(`App Store Connect assignment failed (${response.status})`)
  if (response.status !== 204) throw new RejectedAssignment(`Unexpected App Store Connect response (${response.status})`)
}

/** Assign once and reconcile actual membership after success or uncertain transport. */
export async function assignTestflight(version, token, { inspect = inspectBuild, post = addGroup } = {}) {
  const before = await inspect(version, 'dev', token)
  if (before.processing_state !== 'VALID' || before.expired) throw new Error('App build is not processed or has expired')
  if (before.build_in_group) return before
  let lost = false
  try {
    await post(before.build_id, before.group_id, token)
  } catch (error) {
    if (error instanceof RejectedAssignment) throw error
    // A transport failure does not establish whether Apple applied the change.
    lost = true
  }
  const after = await inspect(version, 'dev', token)
  if (after.build_id !== before.build_id || after.group_id !== before.group_id || !after.build_in_group) {
    throw new Error(
      lost
        ? 'Assignment result uncertain; inspect App Store Connect before retry'
        : 'Assignment not yet verified; inspect App Store Connect before retry'
    )
  }
  return after
}

if (isMain(import.meta.url)) {
  await runCli('App TestFlight assignment', async () => {
    const { values } = cliArgs(['build-version'])
    console.log(sortedJson(await assignTestflight(values['build-version'], process.env.MOBILE_ASC_TOKEN)))
  })
}
