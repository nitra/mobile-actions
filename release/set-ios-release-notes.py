#!/usr/bin/env python3
"""Set the agreed App release notes on existing iOS version localizations."""

import argparse
import importlib.util
import json
import os
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location('submit_ios_review', Path(__file__).with_name('submit-ios-review.py'))
review = importlib.util.module_from_spec(spec)
spec.loader.exec_module(review)
api = review.api
NOTES = review.NOTES
localizations = review.version_localizations


def update(number, token, *, fetch=api.get_json, send=review.mutate):
    """Apply the approved text idempotently; do not create or submit a version."""
    app_id, version_id, build_id = review.preflight(number, token, fetch)
    before = localizations(version_id, token, fetch)
    if all(attrs['whatsNew'] == NOTES for attrs in before.values()):
        return {'version_id': version_id, 'locales': sorted(value['locale'] for value in before.values()),
                'release_notes_verified': True, 'all_metadata_verified': False}
    version = fetch(api.API + f'/v1/appStoreVersions/{version_id}?fields%5BappStoreVersions%5D=appVersionState', token)
    data = version.get('data') if isinstance(version, dict) else None
    if (review.inspector.resource_id(data) != version_id
            or data.get('attributes', {}).get('appVersionState') not in ('PREPARE_FOR_SUBMISSION', 'READY_FOR_REVIEW')):
        raise ValueError('App Store version is not editable')
    if review.submissions(app_id, token, fetch):
        raise ValueError('Existing active review submission requires reconciliation')
    for item_id, attrs in before.items():
        if attrs['whatsNew'] == NOTES:
            continue
        body = {'data': {'type': 'appStoreVersionLocalizations', 'id': item_id, 'attributes': {'whatsNew': NOTES}}}
        send(f'/v1/appStoreVersionLocalizations/{item_id}', token, body, 'PATCH')
    if review.preflight(number, token, fetch) != (app_id, version_id, build_id):
        raise ValueError('App Store version changed while setting release notes')
    after = localizations(version_id, token, fetch)
    if (set(after) != set(before) or any(after[key]['locale'] != before[key]['locale']
                                        or after[key]['whatsNew'] != NOTES for key in before)):
        raise ValueError('App Store release notes could not be verified')
    return {'version_id': version_id, 'locales': sorted(value['locale'] for value in after.values()),
            'release_notes_verified': True, 'all_metadata_verified': False}


def main():
    review.require_ios_lock(os.environ)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-number', required=True)
    args = parser.parse_args()
    print(json.dumps(update(args.build_number, os.environ.get('MOBILE_ASC_TOKEN')), ensure_ascii=False, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f'App iOS release notes failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
