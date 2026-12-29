#!/usr/bin/env python3
"""Read the current App Play edit and calculate a conservative bootstrap floor."""

import importlib.util
import json
import os
import re
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location('play_release', Path(__file__).with_name('release-play-bundle.py'))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
BOOTSTRAP_FLOOR = 109


def inspect(token, generation, environment, *, create=release.create_edit, read=release.inspection.inspect_edit,
            validate=release.committer.validate_edit):
    """Confirm the target track and return a floor from the observed edit and Console inventory."""
    if (not isinstance(token, str) or not token or re.search(r'\s', token)
            or not isinstance(generation, str) or not re.fullmatch(r'[1-9][0-9]*', generation)):
        raise ValueError('Missing Play access token or app lock')
    if environment not in release.inspection.TRACKS:
        raise ValueError('Invalid App Play environment')
    track = release.inspection.TRACKS[environment]
    edit_id = create(token)
    snapshot = read(edit_id, token)
    codes = snapshot.get('current_version_codes') if isinstance(snapshot, dict) else None
    if (not isinstance(codes, list) or any(type(code) is not int or code < 1
                                           or code > release.inspection.MAX_VERSION for code in codes)):
        raise ValueError('Invalid current Play version codes')
    tracks = snapshot.get('tracks')
    if not isinstance(tracks, list) or not any(isinstance(item, dict) and item.get('track') == track for item in tracks):
        raise ValueError(f'App Play edit does not contain target track {track}')
    if environment == 'ua':
        validate(edit_id, token)
    floor = max(BOOTSTRAP_FLOOR, max(codes, default=0) + 1)
    if floor > release.inspection.MAX_VERSION:
        raise ValueError('No Android version codes remain')
    return {'floor': floor, 'edit_id': edit_id, 'complete_store_history_verified': False}


def main():
    result = inspect(os.environ.get('MOBILE_PLAY_ACCESS_TOKEN'), os.environ.get('MOBILE_PLAY_LOCK_GENERATION'),
                     os.environ.get('MOBILE_MOBILE_ENV'))
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError) as error:
        print(f'App Play floor inspection failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
