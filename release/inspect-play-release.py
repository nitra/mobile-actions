#!/usr/bin/env python3
"""Read App Play track release lifecycle states without creating an edit."""

import argparse
import importlib.util
import json
import os
import re
import sys
from pathlib import Path
import mobile_config

spec = importlib.util.spec_from_file_location('inspect_play_edit', Path(__file__).with_name('inspect-play-edit.py'))
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)

TRACKS = api.TRACKS
ROOT = f'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/{mobile_config.APP_ID}/tracks'
STATES = {
    'RELEASE_LIFECYCLE_STATE_UNSPECIFIED', 'RELEASE_LIFECYCLE_STATE_DRAFT',
    'RELEASE_LIFECYCLE_STATE_NOT_SENT_FOR_REVIEW', 'RELEASE_LIFECYCLE_STATE_IN_REVIEW',
    'RELEASE_LIFECYCLE_STATE_APPROVED_NOT_PUBLISHED', 'RELEASE_LIFECYCLE_STATE_NOT_APPROVED',
    'RELEASE_LIFECYCLE_STATE_PUBLISHED',
}


def inspect(environment, number, token, fetch=api.get_json):
    """Report matching releases without claiming rollout, complete history or console state."""
    if environment not in TRACKS or not isinstance(number, str):
        raise ValueError('Invalid release inspection arguments')
    code = api.version_code(number)
    if not isinstance(token, str) or not token or re.search(r'\s', token):
        raise ValueError('Missing Play access token')
    track = TRACKS[environment]
    result = fetch(f'{ROOT}/{track}/releases', token)
    if not isinstance(result, dict) or not isinstance(result.get('releases', []), list) or result.get('nextPageToken'):
        raise ValueError('Invalid Play release list')
    releases = result.get('releases', [])
    if len(releases) > 20:
        raise ValueError('Unexpected Play release list size')
    matches = []
    for release in releases:
        if not isinstance(release, dict) or release.get('track') != track:
            raise ValueError('Unexpected Play release track')
        state = release.get('releaseLifecycleState')
        artifacts = release.get('activeArtifacts', [])
        if state not in STATES or not isinstance(artifacts, list):
            raise ValueError('Invalid Play release state')
        versions = []
        for artifact in artifacts:
            if not isinstance(artifact, dict) or type(artifact.get('versionCode')) is not int:
                raise ValueError('Invalid Play release artifact')
            versions.append(api.version_code(artifact['versionCode']))
        if code in versions:
            matches.append({'state': state, 'version_codes': versions})
    return {'environment': environment, 'track': track, 'version_code': code, 'matches': matches,
            'complete_store_history_verified': False, 'console_pending_changes_verified': False,
            'full_rollout_verified': False, 'device_availability_verified': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--environment', choices=TRACKS, required=True)
    parser.add_argument('--build-number', required=True)
    args = parser.parse_args()
    print(json.dumps(inspect(args.environment, args.build_number, os.environ.get('MOBILE_PLAY_ACCESS_TOKEN')), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError) as error:
        print(f'App Play release inspection failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
