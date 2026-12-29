#!/usr/bin/env python3
"""Record verified App TestFlight availability or App Store submission."""

import argparse
import importlib.util
import json
import os
import re
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location('ios_review', Path(__file__).with_name('submit-ios-review.py'))
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)


def receipt(number, environment, digest, source_sha, run_id, gcs_token, *, get=review.storage.gcs_get):
    """Check upload provenance and whether this exact delivery has a receipt."""
    if (not isinstance(number, str) or not re.fullmatch(r'[1-9][0-9]*', number)
            or environment not in ('dev', 'ua') or not isinstance(digest, str)
            or not re.fullmatch(r'[0-9a-f]{64}', digest) or not isinstance(source_sha, str)
            or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', source_sha)
            or not isinstance(run_id, str) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', run_id)
            or not isinstance(gcs_token, str) or not gcs_token or re.search(r'\s', gcs_token)):
        raise ValueError('Invalid iOS delivery receipt inputs')
    owner = {'platform': 'ios', 'environment': environment, 'sourceSha': source_sha, 'runId': run_id}
    expected = {**owner, 'artifactSha256': digest}
    if (get(f'ios/{number}.json', gcs_token) != owner
            or get(f'ios-upload-attempts/{number}.json', gcs_token) != expected
            or get(f'ios-upload-complete/{number}.json', gcs_token) != expected):
        raise ValueError('iOS upload provenance does not match the delivery')
    name = f'ios-delivery-complete/{number}.json'
    existing = get(name, gcs_token)
    if existing is not None:
        if existing != expected:
            raise ValueError('iOS delivery receipt has an unexpected identity')
        return True
    return False


def record(number, environment, digest, source_sha, run_id, token, gcs_token, *,
           get=review.storage.gcs_get, create=review.storage.gcs_create, inspect=review.inspector.inspect):
    """Verify exact upload provenance and current store state before the durable receipt."""
    if not isinstance(token, str) or not token or re.search(r'\s', token):
        raise ValueError('Missing App Store Connect token')
    if receipt(number, environment, digest, source_sha, run_id, gcs_token, get=get):
        return {'already_recorded': True}
    owner = {'platform': 'ios', 'environment': environment, 'sourceSha': source_sha, 'runId': run_id}
    expected = {**owner, 'artifactSha256': digest}
    name = f'ios-delivery-complete/{number}.json'
    state = inspect('10' + number, environment, token)
    if environment == 'dev':
        if state.get('available_to_group') is not True:
            raise ValueError('internal TestFlight group availability is not confirmed')
    else:
        version = state.get('app_store_version')
        review_marker = get(f'ios-review-attempts/{number}.json', gcs_token)
        if (not isinstance(version, dict) or version.get('releaseType') != 'AFTER_APPROVAL'
                or version.get('appVersionState') not in ('WAITING_FOR_REVIEW', 'IN_REVIEW', 'READY_FOR_DISTRIBUTION')
                or not isinstance(review_marker, dict)
                or review_marker != {**expected, 'appId': state.get('app_id'), 'versionId': version.get('id'),
                                     'buildId': state.get('build_id')}):
            raise ValueError('App App Store submission or provenance is not confirmed')
    create(name, expected, gcs_token)
    return {'already_recorded': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-number', required=True)
    parser.add_argument('--environment', choices=('dev', 'ua'), required=True)
    parser.add_argument('--ipa-sha256', required=True)
    args = parser.parse_args()
    if args.environment == 'ua':
        review.require_ios_lock(os.environ)
    result = record(args.build_number, args.environment, args.ipa_sha256, os.environ.get('MOBILE_SOURCE_SHA'),
                    os.environ.get('MOBILE_RUN_ID'), os.environ.get('MOBILE_ASC_TOKEN'),
                    os.environ.get('MOBILE_GCS_ACCESS_TOKEN'))
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f'App iOS delivery receipt failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
