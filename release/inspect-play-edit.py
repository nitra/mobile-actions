#!/usr/bin/env python3
"""Inspect an existing App Play edit without changing or committing it."""

import json
import os
import re
import sys
import urllib.error
import urllib.request
import mobile_config

ROOT = f'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/{mobile_config.APP_ID}/edits'
MAX_VERSION = 2100000000
TRACKS = {'dev': 'internal', 'ua': 'production'}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def get_json(url, token):
    """Fetch an API response without forwarding the token through a redirect."""
    request = urllib.request.Request(url, headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'})
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise ValueError(f'Google Play API request failed ({error.code})') from error


def version_code(value):
    """Accept only canonical positive Android version codes."""
    if isinstance(value, bool) or not re.fullmatch(r'[1-9][0-9]*', str(value)):
        raise ValueError('Invalid Play version code')
    number = int(value)
    if number > MAX_VERSION:
        raise ValueError('Play version code exceeds Android limit')
    return number


def inspect_edit(edit_id, token, fetch=get_json):
    """Summarize current edit contents, not complete store or console history."""
    if not isinstance(edit_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', edit_id):
        raise ValueError('Invalid Play edit ID')
    if not token or '\r' in token or '\n' in token:
        raise ValueError('Missing Play access token')
    url = f'{ROOT}/{edit_id}'
    edit = fetch(url, token)
    if not isinstance(edit, dict) or edit.get('id') != edit_id:
        raise ValueError('Play edit identity mismatch')
    versions = set()
    for kind in ('apks', 'bundles'):
        result = fetch(f'{url}/{kind}', token)
        if not isinstance(result, dict) or not isinstance(result.get(kind, []), list) or result.get('nextPageToken'):
            raise ValueError(f'Invalid Play {kind} response')
        for item in result.get(kind, []):
            if not isinstance(item, dict):
                raise ValueError(f'Invalid Play {kind} entry')
            versions.add(version_code(item.get('versionCode')))
    result = fetch(f'{url}/tracks', token)
    if not isinstance(result, dict) or not isinstance(result.get('tracks', []), list) or result.get('nextPageToken'):
        raise ValueError('Invalid Play tracks response')
    tracks = []
    for track in result.get('tracks', []):
        if not isinstance(track, dict) or not isinstance(track.get('track'), str) or not isinstance(track.get('releases', []), list):
            raise ValueError('Invalid Play track')
        releases = []
        for release in track.get('releases', []):
            if not isinstance(release, dict) or not isinstance(release.get('status'), str) or not isinstance(release.get('versionCodes', []), list):
                raise ValueError('Invalid Play release')
            codes = [version_code(code) for code in release.get('versionCodes', [])]
            versions.update(codes)
            releases.append({'status': release['status'], 'version_codes': codes})
        tracks.append({'track': track['track'], 'releases': releases})
    return {
        'edit_id': edit_id,
        'current_version_codes': sorted(versions),
        'tracks': tracks,
        'complete_store_history_verified': False,
        'console_pending_changes_verified': False,
    }


if __name__ == '__main__':
    try:
        if len(sys.argv) != 2:
            raise ValueError('Expected an existing Play edit ID')
        print(json.dumps(inspect_edit(sys.argv[1], os.environ.get('MOBILE_PLAY_ACCESS_TOKEN')), sort_keys=True))
    except (OSError, ValueError) as error:
        print(f'App Play edit inspection failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
