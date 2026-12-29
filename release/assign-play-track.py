#!/usr/bin/env python3
"""Assign a verified App bundle to a track inside an existing uncommitted edit."""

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

spec = importlib.util.spec_from_file_location('inspect_play_edit', Path(__file__).with_name('inspect-play-edit.py'))
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)
TRACKS = api.TRACKS


def put_json(url, token, body):
    """Update only the fixed Play endpoint without following redirects."""
    request = urllib.request.Request(url, data=json.dumps(body).encode(), method='PUT', headers={
        'Authorization': f'Bearer {token}', 'Content-Type': 'application/json', 'Accept': 'application/json',
    })
    try:
        with urllib.request.build_opener(api.NoRedirect()).open(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise ValueError(f'Play track update failed ({error.code})') from error


def track_releases(data, track):
    if not isinstance(data, dict) or data.get('track') != track or not isinstance(data.get('releases', []), list):
        raise ValueError('Unexpected Play track response')
    return data.get('releases', [])


def release_codes(release):
    if not isinstance(release, dict) or not isinstance(release.get('versionCodes', []), list):
        raise ValueError('Invalid Play track release')
    return [api.version_code(code) for code in release.get('versionCodes', [])]



def matches_desired(releases, name, codes):
    """Require exactly the intended completed release and retained version codes."""
    if len(releases) != 1:
        return False
    release = releases[0]
    actual = release_codes(release)
    return (release.get('status') == 'completed' and release.get('name') == name
            and len(actual) == len(set(actual)) and set(actual) == codes
            and release.get('userFraction') is None and release.get('countryTargeting') is None)


def assign(edit_id, environment, number, bundle_sha256, token, *, fetch=api.get_json, put=put_json):
    """Assign the exact uploaded bundle; do not commit, submit or alter other tracks."""
    if (not isinstance(edit_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', edit_id)
            or environment not in TRACKS or not isinstance(number, str)
            or not isinstance(bundle_sha256, str) or not re.fullmatch(r'[0-9a-f]{64}', bundle_sha256)
            or not isinstance(token, str) or not token or re.search(r'\s', token)):
        raise ValueError('Invalid Play track assignment arguments')
    code = api.version_code(number)
    root = f'{api.ROOT}/{edit_id}'
    edit = fetch(root, token)
    if not isinstance(edit, dict) or edit.get('id') != edit_id:
        raise ValueError('Play edit identity mismatch')
    data = fetch(f'{root}/bundles', token)
    if not isinstance(data, dict) or not isinstance(data.get('bundles', []), list) or data.get('nextPageToken'):
        raise ValueError('Invalid Play bundle list')
    matches = [bundle for bundle in data.get('bundles', []) if isinstance(bundle, dict)
               and type(bundle.get('versionCode')) is int and bundle['versionCode'] == code]
    if len(matches) != 1 or matches[0].get('sha256') != bundle_sha256:
        raise ValueError('Play edit does not contain the expected bundle and SHA-256')
    track = TRACKS[environment]
    url = f'{root}/tracks/{track}'
    before = track_releases(fetch(url, token), track)
    retained = set()
    for release in before:
        codes = release_codes(release)
        status = release.get('status')
        if status == 'completed':
            retained.update(codes)
        elif (status == 'draft'
              and {'codes': codes, 'name': release.get('name')} in mobile_config.PLAY_REPLACEABLE_DRAFTS.get(environment, [])):
            # Чернетку, явно перелічену в конфігу застосунку, дозволено замінити.
            continue
        else:
            raise ValueError('Track contains an unapproved draft or unfinished rollout')
    if any(existing > code for existing in retained):
        raise ValueError('A newer version already exists on the target track')
    # Старі APK, які підтримують пристрої нижче мінімуму нового bundle, треба залишати в релізі.
    legacy_codes = retained & set(mobile_config.PLAY_LEGACY_CODES.get(environment, []))
    desired_codes = legacy_codes | {code}
    desired_name = f'1.0.{number}'
    if matches_desired(before, desired_name, desired_codes):
        return {'edit_id': edit_id, 'track': track, 'version_code': code,
                'version_codes': sorted(desired_codes), 'committed': False}
    body = {'track': track, 'releases': [{'name': desired_name, 'status': 'completed',
                                          'versionCodes': [str(value) for value in sorted(desired_codes)]}]}
    try:
        put(url, token, body)
    except OSError:
        # Never blindly repeat a possibly applied update.
        after = track_releases(fetch(url, token), track)
        if not matches_desired(after, desired_name, desired_codes):
            raise ValueError('Track update result uncertain; inspect edit before retry') from None
    else:
        after = track_releases(fetch(url, token), track)
        if not matches_desired(after, desired_name, desired_codes):
            raise ValueError('Track update not verified; inspect edit before retry')
    return {'edit_id': edit_id, 'track': track, 'version_code': code,
                'version_codes': sorted(desired_codes), 'committed': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--edit-id', required=True)
    parser.add_argument('--environment', choices=TRACKS, required=True)
    parser.add_argument('--build-number', required=True)
    parser.add_argument('--bundle-sha256', required=True)
    args = parser.parse_args()
    print(json.dumps(assign(args.edit_id, args.environment, args.build_number, args.bundle_sha256,
                            os.environ.get('MOBILE_PLAY_ACCESS_TOKEN')), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError) as error:
        print(f'App Play track assignment failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
