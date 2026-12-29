#!/usr/bin/env python3
"""Resume a known-not-committed App Play edit under the existing app lock."""

import argparse
import importlib.util
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

spec = importlib.util.spec_from_file_location('commit_play_edit', Path(__file__).with_name('commit-play-edit.py'))
commit_api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(commit_api)
api = commit_api.api


def latest_safe_attempt(number, environment, source_sha, run_id, digest, token, *, get=commit_api.gcs_get):
    expected = {'platform': 'android', 'environment': environment, 'sourceSha': source_sha, 'runId': run_id}
    if get(f'android/{number}.json', token) != expected:
        raise ValueError('Android build reservation does not match this run')
    if get(f'android-upload-attempts/{number}.json', token) != {**expected, 'artifactSha256': digest}:
        raise ValueError('Android upload marker does not match this artifact')
    last = None
    for sequence in range(1, 1001):
        base = f'android-commit-attempts/{number}/{sequence}'
        attempt = get(f'{base}.json', token)
        if attempt is None:
            if last is None:
                raise ValueError('No verified Play review conflict exists')
            return last
        if (not isinstance(attempt, dict) or set(attempt) != set(expected) | {'artifactSha256', 'editId', 'versionCodes'}
                or any(attempt.get(key) != value for key, value in {**expected, 'artifactSha256': digest}.items())
                or not isinstance(attempt.get('editId'), str)
                or not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', attempt['editId'])
                or not isinstance(attempt.get('versionCodes'), list)
                or not attempt['versionCodes']
                or any(type(code) is not int or code < 1 for code in attempt['versionCodes'])
                or sorted(set(attempt['versionCodes'])) != attempt['versionCodes']
                or (last is not None and attempt != last)):
            raise ValueError('Previous Play commit attempt has unexpected identity')
        if get(f'{base}-not-committed.json', token) != {'reason': 'CHANGES_ALREADY_IN_REVIEW'}:
            raise ValueError('Previous Play commit outcome is unresolved; reconcile before retry')
        last = attempt
    raise ValueError('Too many Play commit attempts')


def read_edit(edit_id, token):
    request = urllib.request.Request(f'{api.ROOT}/{edit_id}', headers={
        'Authorization': f'Bearer {token}', 'Accept': 'application/json',
    })
    try:
        with urllib.request.build_opener(api.NoRedirect()).open(request, timeout=30) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise ValueError(f'Play edit lookup failed ({error.code})') from error
    if not isinstance(result, dict) or result.get('id') != edit_id:
        raise ValueError('Play edit identity is uncertain')
    return result


def resume(number, environment, digest, play_token, source_sha, run_id, gcs_token, lock_generation, *,
           last_attempt=latest_safe_attempt, get_edit=read_edit, fetch=api.get_json, commit=commit_api.commit):
    """Retry only after a proven review conflict; never repeat an uncertain commit or upload."""
    if (not isinstance(number, str) or environment not in commit_api.assignment.TRACKS
            or not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)
            or not isinstance(lock_generation, str) or not re.fullmatch(r'[1-9][0-9]*', lock_generation)
            or not isinstance(play_token, str) or not play_token or re.search(r'\s', play_token)
            or not isinstance(gcs_token, str) or not gcs_token or re.search(r'\s', gcs_token)
            or not isinstance(source_sha, str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', source_sha)
            or not isinstance(run_id, str) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', run_id)):
        raise ValueError('Invalid Play resume inputs or missing lock')
    code = api.version_code(number)
    attempt = last_attempt(number, environment, source_sha, run_id, digest, gcs_token)
    edit_id = attempt['editId']
    if get_edit(edit_id, play_token) is None:
        # Another actor may have invalidated or committed the edit after the
        # recorded conflict. Do not infer publication or reuse the build number.
        raise ValueError('Play edit is unavailable; reconcile store state before building or retrying')
    track = commit_api.assignment.TRACKS[environment]
    result = fetch(f'{api.ROOT}/{edit_id}/tracks/{track}', play_token)
    releases = commit_api.assignment.track_releases(result, track)
    if len(releases) != 1:
        raise ValueError('Play track changed; reconcile before retry')
    codes = commit_api.assignment.release_codes(releases[0])
    if (not codes or code not in codes or max(codes) != code or set(codes) != set(attempt['versionCodes'])
            or not commit_api.assignment.matches_desired(releases, f'1.0.{number}', set(attempt['versionCodes']))):
        raise ValueError('Play track changed; reconcile before retry')
    outcome = commit(edit_id, environment, number, digest, [str(value) for value in codes], play_token,
                     source_sha, run_id, gcs_token)
    return {'status': 'commit_attempted', 'edit_id': edit_id, 'requires_new_build': False, 'commit': outcome}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-number', required=True)
    parser.add_argument('--environment', choices=commit_api.assignment.TRACKS, required=True)
    parser.add_argument('--bundle-sha256', required=True)
    args = parser.parse_args()
    result = resume(args.build_number, args.environment, args.bundle_sha256, os.environ.get('MOBILE_PLAY_ACCESS_TOKEN'),
                    os.environ.get('MOBILE_SOURCE_SHA'), os.environ.get('MOBILE_RUN_ID'),
                    os.environ.get('MOBILE_GCS_ACCESS_TOKEN'), os.environ.get('MOBILE_PLAY_LOCK_GENERATION'))
    print(json.dumps(result, sort_keys=True))
    outcome = result.get('commit', {})
    if outcome.get('retryable_after_review'):
        commit_api.write_wait_receipt(os.environ.get('MOBILE_PLAY_WAIT_RECEIPT'), outcome,
                                      args.build_number, args.bundle_sha256)
        raise SystemExit(75)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f'App Play resume failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
