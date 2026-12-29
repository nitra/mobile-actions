#!/usr/bin/env python3
"""Submit an already prepared App iOS version in its own review submission."""

import argparse
import importlib.util
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path
import mobile_config


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


inspector = load('inspect_ios_build', 'inspect-ios-build.py')
storage = load('commit_play_edit', 'commit-play-edit.py')
api = inspector.api
NOTES = mobile_config.RELEASE_NOTES


def mutate(path, token, body, method):
    """Use only a caller-constructed Apple API path without redirects."""
    request = urllib.request.Request(api.API + path, data=json.dumps(body).encode(), method=method, headers={
        'Authorization': f'Bearer {token}', 'Content-Type': 'application/json', 'Accept': 'application/json',
    })
    try:
        with urllib.request.build_opener(api.NoRedirect()).open(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise ValueError(f'App Store Connect request failed ({error.code}); reconcile before retry') from error


def claim_review(number, source_sha, run_id, digest, app_id, version_id, build_id, token, *,
                 get=storage.gcs_get, create=storage.gcs_create):
    expected = {'platform': 'ios', 'environment': 'ua', 'sourceSha': source_sha, 'runId': run_id}
    if get(f'ios/{number}.json', token) != expected:
        raise ValueError('iOS build reservation does not match this run')
    if get(f'ios-upload-attempts/{number}.json', token) != {**expected, 'artifactSha256': digest}:
        raise ValueError('iOS upload marker does not match this artifact')
    name = f'ios-review-attempts/{number}.json'
    create(name, {**expected, 'artifactSha256': digest, 'appId': app_id, 'versionId': version_id,
                  'buildId': build_id}, token)



def version_localizations(version_id, token, fetch):
    path = (f'/v1/appStoreVersions/{version_id}/appStoreVersionLocalizations?'
            'fields%5BappStoreVersionLocalizations%5D=locale,whatsNew&limit=200')
    items = list(api.pages(path, token, fetch))
    if not items:
        raise ValueError('App Store version has no localizations')
    result = {}
    locales = set()
    for item in items:
        item_id = inspector.resource_id(item)
        attrs = item.get('attributes', {})
        locale = attrs.get('locale')
        if (not isinstance(locale, str) or not locale or locale in locales or item_id in result
                or (attrs.get('whatsNew') is not None and not isinstance(attrs['whatsNew'], str))):
            raise ValueError('Invalid App Store localization')
        locales.add(locale)
        result[item_id] = {'locale': locale, 'whatsNew': attrs.get('whatsNew')}
    return result


def require_release_notes(version_id, token, fetch):
    if any(item['whatsNew'] != NOTES for item in version_localizations(version_id, token, fetch).values()):
        raise ValueError('App release notes are missing or differ from the approved text')


def review_items(submission_id, token, fetch):
    path = (f'/v1/reviewSubmissions/{submission_id}/items?'
            'fields%5BreviewSubmissionItems%5D=state,appStoreVersion&include=appStoreVersion&limit=200')
    return list(api.pages(path, token, fetch))


def sole_item(submission_id, version_id, token, fetch):
    items = review_items(submission_id, token, fetch)
    if len(items) != 1:
        return False
    item = items[0]
    relationships = item.get('relationships', {}) if isinstance(item, dict) else {}
    if not isinstance(relationships, dict):
        return False
    target = relationships.get('appStoreVersion', {}).get('data')
    other_data = any(isinstance(value, dict) and value.get('data') is not None
                     for name, value in relationships.items() if name != 'appStoreVersion')
    return target == {'type': 'appStoreVersions', 'id': version_id} and not other_data


def preflight(number, token, fetch):
    """Identify the exact app, prepared version and already-associated build."""
    if not isinstance(number, str) or not re.fullmatch(r'[1-9][0-9]*', number):
        raise ValueError('Invalid build number')
    api.number_from_build('10' + number)
    if not isinstance(token, str) or not token or re.search(r'\s', token):
        raise ValueError('Missing App Store Connect token')
    apps = list(api.pages(f'/v1/apps?filter%5BbundleId%5D={mobile_config.APP_ID}&fields%5Bapps%5D=bundleId&limit=200', token, fetch))
    if len(apps) != 1 or apps[0].get('attributes', {}).get('bundleId') != api.BUNDLE_ID:
        raise ValueError('Expected exactly one App app')
    app_id = inspector.resource_id(apps[0])
    path = (f'/v1/apps/{app_id}/appStoreVersions?filter%5Bplatform%5D=IOS&'
            'fields%5BappStoreVersions%5D=platform,versionString,appVersionState,releaseType&limit=200')
    versions = list(api.pages(path, token, fetch))
    matches = [item for item in versions if item.get('attributes', {}).get('versionString') == f'1.0.{number}']
    if len(matches) != 1:
        raise ValueError('Expected one prepared App Store version')
    version = matches[0]
    attrs = version.get('attributes', {})
    if (attrs.get('platform') != 'IOS' or attrs.get('releaseType') != 'AFTER_APPROVAL'
            or attrs.get('appVersionState') not in ('PREPARE_FOR_SUBMISSION', 'READY_FOR_REVIEW',
                                                     'WAITING_FOR_REVIEW', 'IN_REVIEW')):
        raise ValueError('Unexpected App Store version state or release settings')
    version_id = inspector.resource_id(version)
    build_response = fetch(api.API + f'/v1/appStoreVersions/{version_id}/build?'
                           'fields%5Bbuilds%5D=version,processingState,expired', token)
    build = build_response.get('data') if isinstance(build_response, dict) else None
    attrs = build.get('attributes', {}) if isinstance(build, dict) else {}
    if attrs.get('version') != '10' + number or attrs.get('processingState') != 'VALID' or attrs.get('expired') is not False:
        raise ValueError('App Store version does not reference the expected processed build')
    return app_id, version_id, inspector.resource_id(build)


def submissions(app_id, token, fetch):
    path = f'/v1/apps/{app_id}/reviewSubmissions?filter%5Bplatform%5D=IOS&limit=200'
    result = []
    for item in api.pages(path, token, fetch):
        attrs = item.get('attributes', {}) if isinstance(item, dict) else {}
        state = attrs.get('state')
        if attrs.get('platform') != 'IOS' or state not in {
            'READY_FOR_REVIEW', 'WAITING_FOR_REVIEW', 'IN_REVIEW', 'UNRESOLVED_ISSUES',
            'CANCELING', 'COMPLETING', 'COMPLETE',
        }:
            raise ValueError('Unexpected Apple review submission state')
        if state != 'COMPLETE':
            result.append(item)
    return result


def submit(number, digest, source_sha, run_id, token, gcs_token, *, fetch=api.get_json,
           send=mutate, claim=claim_review, get=storage.gcs_get, record=storage.gcs_create):
    if (not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)
            or not isinstance(source_sha, str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', source_sha)
            or not isinstance(run_id, str) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', run_id)
            or not isinstance(gcs_token, str) or not gcs_token or re.search(r'\s', gcs_token)):
        raise ValueError('Invalid review reservation arguments')
    app_id, version_id, build_id = preflight(number, token, fetch)
    require_release_notes(version_id, token, fetch)
    active = submissions(app_id, token, fetch)
    owner = {'platform': 'ios', 'environment': 'ua', 'sourceSha': source_sha, 'runId': run_id,
             'artifactSha256': digest, 'appId': app_id, 'versionId': version_id, 'buildId': build_id}
    marker = f'ios-review-submissions/{number}.json'
    if active:
        if len(active) != 1:
            raise ValueError('Existing active review submission requires reconciliation')
        existing = active[0]
        submission_id = inspector.resource_id(existing)
        state = existing['attributes']['state']
        has_target = sole_item(submission_id, version_id, token, fetch)
        if state in ('WAITING_FOR_REVIEW', 'IN_REVIEW') and has_target:
            return {'submission_id': submission_id, 'already_submitted': True, 'published': False}
        if (state != 'READY_FOR_REVIEW'
                or get(f'ios-review-attempts/{number}.json', gcs_token) != owner
                or get(marker, gcs_token) != {**owner, 'submissionId': submission_id}
                or (not has_target and review_items(submission_id, token, fetch))):
            raise ValueError('Existing active review submission requires reconciliation')
    else:
        claim(number, source_sha, run_id, digest, app_id, version_id, build_id, gcs_token)
        create = {'data': {'type': 'reviewSubmissions', 'attributes': {'platform': 'IOS'},
                           'relationships': {'app': {'data': {'type': 'apps', 'id': app_id}}}}}
        created = send('/v1/reviewSubmissions', token, create, 'POST')
        submission = created.get('data') if isinstance(created, dict) else None
        submission_id = inspector.resource_id(submission)
        record(marker, {**owner, 'submissionId': submission_id}, gcs_token)
        if submission.get('attributes', {}).get('state') != 'READY_FOR_REVIEW':
            raise ValueError('New Apple submission state uncertain; reconcile before retry')
        has_target = False
    if not has_target:
        item = {'data': {'type': 'reviewSubmissionItems', 'relationships': {
            'reviewSubmission': {'data': {'type': 'reviewSubmissions', 'id': submission_id}},
            'appStoreVersion': {'data': {'type': 'appStoreVersions', 'id': version_id}},
        }}}
        send('/v1/reviewSubmissionItems', token, item, 'POST')
    if preflight(number, token, fetch) != (app_id, version_id, build_id) or not sole_item(submission_id, version_id, token, fetch):
        raise ValueError('Review submission contents changed; reconcile before retry')
    require_release_notes(version_id, token, fetch)
    active = submissions(app_id, token, fetch)
    if len(active) != 1 or inspector.resource_id(active[0]) != submission_id or active[0]['attributes']['state'] != 'READY_FOR_REVIEW':
        raise ValueError('Review submissions changed; reconcile before retry')
    body = {'data': {'type': 'reviewSubmissions', 'id': submission_id, 'attributes': {'submitted': True}}}
    send(f'/v1/reviewSubmissions/{submission_id}', token, body, 'PATCH')
    current = fetch(api.API + f'/v1/reviewSubmissions/{submission_id}', token)
    current = current.get('data') if isinstance(current, dict) else None
    if (inspector.resource_id(current) != submission_id
            or current.get('attributes', {}).get('state') not in ('WAITING_FOR_REVIEW', 'IN_REVIEW')):
        raise ValueError('Apple submission result uncertain; reconcile before retry')
    return {'submission_id': submission_id, 'already_submitted': False, 'published': False}


def require_ios_lock(environment):
    """Reject accidental CLI mutations outside the iOS production lock wrapper."""
    value = environment.get('MOBILE_IOS_LOCK_GENERATION')
    if not isinstance(value, str) or not re.fullmatch(r'[1-9][0-9]*', value):
        raise ValueError('Missing iOS production lock generation')


def main():
    require_ios_lock(os.environ)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-number', required=True)
    parser.add_argument('--ipa-sha256', required=True)
    args = parser.parse_args()
    result = submit(args.build_number, args.ipa_sha256, os.environ.get('MOBILE_SOURCE_SHA'),
                    os.environ.get('MOBILE_RUN_ID'), os.environ.get('MOBILE_ASC_TOKEN'),
                    os.environ.get('MOBILE_GCS_ACCESS_TOKEN'))
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f'App iOS review submission failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
