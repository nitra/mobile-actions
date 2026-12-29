#!/usr/bin/env python3
"""Commit a verified App Play edit without cancelling a release already in review."""

import argparse
import importlib.util
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


assignment = load('assign_play_track', 'assign-play-track.py')
storage = load('mobile_storage', 'upload-ios-ipa.py')
api = assignment.api


def request_json(url, token, *, data=None, method='GET', allow_missing=False):
    headers = {'Authorization': f'Bearer {token}', 'Accept': 'application/json'}
    if data is not None:
        headers['Content-Type'] = 'application/json'
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.build_opener(api.NoRedirect()).open(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        if allow_missing and error.code == 404:
            return None
        raise


def gcs_get(name, token):
    path = urllib.parse.quote(storage.mobile_config.record_name(name), safe='')
    return request_json(f'{storage.API}/storage/v1/b/{storage.BUCKET}/o/{path}?alt=media', token, allow_missing=True)


def gcs_create(name, value, token):
    name = storage.mobile_config.record_name(name)
    query = urllib.parse.urlencode({'uploadType': 'media', 'name': name, 'ifGenerationMatch': '0'})
    result = request_json(f'{storage.API}/upload/storage/v1/b/{storage.BUCKET}/o?{query}', token,
                          data=json.dumps(value).encode(), method='POST')
    if not isinstance(result, dict) or result.get('name') != name or not result.get('generation'):
        raise ValueError('Commit marker creation could not be verified')


def claim_commit(number, environment, source_sha, run_id, digest, edit_id, codes, gcs_token, *, get=gcs_get, create=gcs_create):
    """Allow a new attempt only after all previous attempts have a known non-commit result."""
    expected = {'platform': 'android', 'environment': environment, 'sourceSha': source_sha, 'runId': run_id}
    if get(f'android/{number}.json', gcs_token) != expected:
        raise ValueError('Android build reservation does not match this run')
    if get(f'android-upload-attempts/{number}.json', gcs_token) != {**expected, 'artifactSha256': digest}:
        raise ValueError('Android upload marker does not match this artifact')
    for sequence in range(1, 1001):
        base = f'android-commit-attempts/{number}/{sequence}'
        attempt = get(f'{base}.json', gcs_token)
        if attempt is None:
            create(f'{base}.json', {**expected, 'artifactSha256': digest, 'editId': edit_id, 'versionCodes': codes}, gcs_token)
            return base
        if attempt != {**expected, 'artifactSha256': digest, 'editId': edit_id, 'versionCodes': codes}:
            raise ValueError('Previous Play commit attempt has unexpected identity')
        if get(f'{base}-not-committed.json', gcs_token) != {'reason': 'CHANGES_ALREADY_IN_REVIEW'}:
            raise ValueError('Previous Play commit outcome is unresolved; reconcile before retry')
    raise ValueError('Too many Play commit attempts')


def validate_edit(edit_id, token, *, request=request_json):
    """Validate the edit and report the Play error without printing credentials."""
    try:
        result = request(f'{api.ROOT}/{edit_id}:validate', token, data=b'', method='POST')
    except urllib.error.HTTPError as error:
        message = ''
        try:
            response = json.loads(error.read(16384))
            message = response.get('error', {}).get('message', '')
            if not isinstance(message, str):
                message = ''
        except (ValueError, AttributeError):
            pass
        finally:
            error.close()
        message = ' '.join(message.replace(token, '[redacted]').split())[:500]
        detail = f': {message}' if message else ''
        raise ValueError(f'Play edit validation failed (HTTP {error.code}){detail}') from None
    if not isinstance(result, dict) or result.get('id') != edit_id:
        raise ValueError('Play edit validation did not confirm the intended edit')


def commit(edit_id, environment, number, digest, codes, play_token, source_sha, run_id, gcs_token, *,
           fetch=api.get_json, request=request_json, claim=claim_commit, create=gcs_create):
    """Verify App edit and commit once; return retryable only for Google's explicit review conflict."""
    if (not isinstance(edit_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', edit_id)
            or environment not in assignment.TRACKS or not isinstance(number, str)
            or not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)
            or not isinstance(play_token, str) or not play_token or re.search(r'\s', play_token)
            or not isinstance(gcs_token, str) or not gcs_token or re.search(r'\s', gcs_token)
            or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', source_sha or '')
            or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', run_id or '')):
        raise ValueError('Invalid Play commit arguments')
    code = api.version_code(number)
    if not isinstance(codes, list) or not codes:
        raise ValueError('Expected retained version codes')
    expected_codes = [api.version_code(value) for value in codes]
    if len(set(expected_codes)) != len(expected_codes) or code not in expected_codes or max(expected_codes) != code:
        raise ValueError('Invalid retained version codes')
    root = f'{api.ROOT}/{edit_id}'
    edit = fetch(root, play_token)
    if not isinstance(edit, dict) or edit.get('id') != edit_id:
        raise ValueError('Play edit identity mismatch')
    bundles = fetch(f'{root}/bundles', play_token)
    if not isinstance(bundles, dict) or not isinstance(bundles.get('bundles', []), list) or bundles.get('nextPageToken'):
        raise ValueError('Invalid Play bundle list')
    matching = [item for item in bundles.get('bundles', []) if isinstance(item, dict)
                and type(item.get('versionCode')) is int and item['versionCode'] == code and item.get('sha256') == digest]
    if len(matching) != 1:
        raise ValueError('Play edit does not contain the expected bundle')
    track = assignment.TRACKS[environment]
    releases = assignment.track_releases(fetch(f'{root}/tracks/{track}', play_token), track)
    if not assignment.matches_desired(releases, f'1.0.{number}', set(expected_codes)):
        raise ValueError('Play track does not match the intended release')
    validate_edit(edit_id, play_token, request=request)
    marker = claim(number, environment, source_sha, run_id, digest, edit_id, sorted(expected_codes), gcs_token)
    try:
        result = request(f'{root}:commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW', play_token, data=b'', method='POST')
    except urllib.error.HTTPError as error:
        if error.code == 400:
            try:
                detail = json.load(error).get('error', {}).get('details', [])
                is_review = any(isinstance(item, dict) and item.get('reason') == 'CHANGES_ALREADY_IN_REVIEW' for item in detail)
            except (ValueError, AttributeError):
                is_review = False
            finally:
                error.close()
            if is_review:
                create(f'{marker}-not-committed.json', {'reason': 'CHANGES_ALREADY_IN_REVIEW'}, gcs_token)
                return {'edit_id': edit_id, 'committed': False, 'retryable_after_review': True, 'retry_marker': marker}
        raise ValueError(f'Play commit failed ({error.code}); reconcile before retry') from error
    except (OSError, ValueError) as error:
        raise ValueError('Play commit outcome is uncertain; reconcile before retry') from error
    if not isinstance(result, dict) or result.get('id') != edit_id:
        raise ValueError('Play commit response is uncertain; reconcile before retry')
    # Persist confirmation for later scheduling; failure must not trigger another commit.
    create(f'{marker}-committed.json', {'editId': edit_id}, gcs_token)
    return {'edit_id': edit_id, 'committed': True, 'review_or_publication_verified': False}


def write_wait_receipt(path, result, number, digest):
    """Record only a durably confirmed review conflict for the lock wrapper."""
    if path:
        descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(descriptor, 'w') as file:
            json.dump({'marker': result['retry_marker'], 'editId': result['edit_id'], 'number': number,
                       'artifactSha256': digest}, file)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--edit-id', required=True)
    parser.add_argument('--environment', choices=assignment.TRACKS, required=True)
    parser.add_argument('--build-number', required=True)
    parser.add_argument('--bundle-sha256', required=True)
    parser.add_argument('--version-codes', required=True, help='Comma-separated exact version codes in the desired release')
    args = parser.parse_args()
    result = commit(args.edit_id, args.environment, args.build_number, args.bundle_sha256, args.version_codes.split(','),
                    os.environ.get('MOBILE_PLAY_ACCESS_TOKEN'), os.environ.get('MOBILE_SOURCE_SHA'),
                    os.environ.get('MOBILE_RUN_ID'), os.environ.get('MOBILE_GCS_ACCESS_TOKEN'))
    print(json.dumps(result, sort_keys=True))
    if result.get('retryable_after_review'):
        write_wait_receipt(os.environ.get('MOBILE_PLAY_WAIT_RECEIPT'), result, args.build_number, args.bundle_sha256)
        raise SystemExit(75)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError) as error:
        print(f'App Play commit failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
