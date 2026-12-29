#!/usr/bin/env python3
"""Create the next App iOS App Store version with the exact processed build."""

import argparse
import importlib.util
import json
import os
import re
import sys
from pathlib import Path
import mobile_config


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


review = load('submit_ios_review', 'submit-ios-review.py')
api = review.api


def claim_version(number, source_sha, run_id, digest, app_id, build_id, token, *,
                  get=review.storage.gcs_get, create=review.storage.gcs_create):
    expected = {'platform': 'ios', 'environment': 'ua', 'sourceSha': source_sha, 'runId': run_id}
    if get(f'ios/{number}.json', token) != expected:
        raise ValueError('iOS build reservation does not match this run')
    if get(f'ios-upload-attempts/{number}.json', token) != {**expected, 'artifactSha256': digest}:
        raise ValueError('iOS upload marker does not match this artifact')
    create(f'ios-version-attempts/{number}.json', {**expected, 'artifactSha256': digest,
                                                   'appId': app_id, 'buildId': build_id}, token)


def find_app_and_build(number, token, fetch):
    if not isinstance(number, str) or not re.fullmatch(r'[1-9][0-9]*', number):
        raise ValueError('Invalid build number')
    api.number_from_build('10' + number)
    if not isinstance(token, str) or not token or re.search(r'\s', token):
        raise ValueError('Missing App Store Connect token')
    apps = list(api.pages(f'/v1/apps?filter%5BbundleId%5D={mobile_config.APP_ID}&fields%5Bapps%5D=bundleId&limit=200', token, fetch))
    if len(apps) != 1 or apps[0].get('attributes', {}).get('bundleId') != api.BUNDLE_ID:
        raise ValueError('Expected exactly one App app')
    app_id = review.inspector.resource_id(apps[0])
    path = f'/v1/apps/{app_id}/builds?fields%5Bbuilds%5D=version,processingState,expired&limit=200'
    builds = list(api.pages(path, token, fetch))
    matches = [build for build in builds if build.get('attributes', {}).get('version') == '10' + number]
    if len(matches) != 1:
        raise ValueError('Expected exactly one App build')
    build = matches[0]
    attrs = build.get('attributes', {})
    if attrs.get('processingState') != 'VALID' or attrs.get('expired') is not False:
        raise ValueError('App build is not processed or has expired')
    return app_id, review.inspector.resource_id(build)


def versions(app_id, token, fetch):
    path = (f'/v1/apps/{app_id}/appStoreVersions?filter%5Bplatform%5D=IOS&'
            'fields%5BappStoreVersions%5D=platform,versionString,appVersionState,releaseType&limit=200')
    result = list(api.pages(path, token, fetch))
    for item in result:
        if not isinstance(item, dict) or item.get('attributes', {}).get('platform') != 'IOS':
            raise ValueError('Unexpected App Store version platform')
    return result


def prepare(number, digest, source_sha, run_id, token, gcs_token, *, fetch=api.get_json,
            send=review.mutate, claim=claim_version):
    if (not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)
            or not isinstance(source_sha, str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', source_sha)
            or not isinstance(run_id, str) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', run_id)
            or not isinstance(gcs_token, str) or not gcs_token or re.search(r'\s', gcs_token)):
        raise ValueError('Invalid iOS version reservation arguments')
    app_id, build_id = find_app_and_build(number, token, fetch)
    current = versions(app_id, token, fetch)
    matches = [item for item in current if item.get('attributes', {}).get('versionString') == f'1.0.{number}']
    if len(matches) > 1:
        raise ValueError('Duplicate target App Store versions')
    if matches:
        existing = review.preflight(number, token, fetch)
        if existing != (app_id, review.inspector.resource_id(matches[0]), build_id):
            raise ValueError('Existing App Store version does not match the App build')
        return {'app_id': app_id, 'version_id': existing[1], 'build_id': build_id,
                'already_existed': True, 'metadata_complete_verified': False}
    ready = [item for item in current if item.get('attributes', {}).get('appVersionState') == 'READY_FOR_DISTRIBUTION']
    if not ready:
        raise ValueError('No distributed iOS version found')
    # App Store Connect can report several historical versions as ready for distribution.
    for item in ready:
        value = item['attributes'].get('versionString')
        if not isinstance(value, str) or not re.fullmatch(r'[0-9]+(?:\.[0-9]+){1,2}', value):
            raise ValueError('Unexpected distributed App Store version format')
        parts = tuple(int(part) for part in value.split('.'))
        if (parts + (0,) * (3 - len(parts))) >= (1, 0, int(number)):
            raise ValueError('Target App Store version is not newer than every distributed version')
    if review.submissions(app_id, token, fetch):
        raise ValueError('An active Apple review submission requires reconciliation')
    claim(number, source_sha, run_id, digest, app_id, build_id, gcs_token)
    body = {'data': {'type': 'appStoreVersions',
                     'attributes': {'platform': 'IOS', 'versionString': f'1.0.{number}', 'releaseType': 'AFTER_APPROVAL'},
                     'relationships': {'app': {'data': {'type': 'apps', 'id': app_id}},
                                       'build': {'data': {'type': 'builds', 'id': build_id}}}}}
    result = send('/v1/appStoreVersions', token, body, 'POST')
    created = result.get('data') if isinstance(result, dict) else None
    version_id = review.inspector.resource_id(created)
    if review.preflight(number, token, fetch) != (app_id, version_id, build_id):
        raise ValueError('Created App Store version could not be verified')
    return {'app_id': app_id, 'version_id': version_id, 'build_id': build_id,
            'already_existed': False, 'metadata_complete_verified': False}


def main():
    review.require_ios_lock(os.environ)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-number', required=True)
    parser.add_argument('--ipa-sha256', required=True)
    args = parser.parse_args()
    result = prepare(args.build_number, args.ipa_sha256, os.environ.get('MOBILE_SOURCE_SHA'),
                     os.environ.get('MOBILE_RUN_ID'), os.environ.get('MOBILE_ASC_TOKEN'),
                     os.environ.get('MOBILE_GCS_ACCESS_TOKEN'))
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f'App iOS version preparation failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
