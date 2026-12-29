#!/usr/bin/env python3
"""Release one signed App AAB through a single Google Play edit under the app lock."""

import argparse
import importlib.util
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


inspection = load('inspect_play_edit', 'inspect-play-edit.py')
uploader = load('upload_android_bundle', 'upload-android-bundle.py')
assignment = load('assign_play_track', 'assign-play-track.py')
committer = load('commit_play_edit', 'commit-play-edit.py')


def create_edit(token):
    request = urllib.request.Request(inspection.ROOT, data=b'{}', method='POST', headers={
        'Authorization': f'Bearer {token}', 'Content-Type': 'application/json', 'Accept': 'application/json',
    })
    try:
        with urllib.request.build_opener(inspection.NoRedirect()).open(request, timeout=30) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        raise ValueError(f'Could not create Play edit ({error.code})') from error
    edit_id = result.get('id') if isinstance(result, dict) else None
    if not isinstance(edit_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', edit_id):
        raise ValueError('Play edit creation outcome is uncertain')
    return edit_id


def release(aab, number, environment, tool, cert, fingerprint, play_token, source_sha, run_id, gcs_token,
            temp_root, lock_generation, *, verify_metadata=uploader.metadata.verify_aab,
            verify_signature=uploader.signature.verify_signature, create=create_edit,
            inspect=inspection.inspect_edit, upload=uploader.upload, record=committer.gcs_create,
            assign=assignment.assign, commit=committer.commit):
    """Run ordered release steps; caller must hold the Play app lock throughout."""
    if (environment not in ('dev', 'ua') or not isinstance(number, str)
            or not isinstance(lock_generation, str) or not re.fullmatch(r'[1-9][0-9]*', lock_generation)
            or not isinstance(play_token, str) or not play_token or re.search(r'\s', play_token)
            or not isinstance(gcs_token, str) or not gcs_token or re.search(r'\s', gcs_token)
            or not isinstance(source_sha, str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', source_sha)
            or not isinstance(run_id, str) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', run_id)
            or not isinstance(fingerprint, str) or not re.fullmatch(r'(?:[0-9a-fA-F]{2}:?){31}[0-9a-fA-F]{2}', fingerprint)
            or not temp_root or not Path(temp_root).is_dir()
            or not all(Path(path).is_file() for path in (aab, tool, cert))):
        raise ValueError('Invalid App Play release inputs or missing lock')
    code = inspection.version_code(number)
    # Validate before creating an edit, then upload verifies its isolated copy again.
    verify_metadata(aab, environment, number, tool)
    verify_signature(aab, cert, fingerprint)
    edit_id = create(play_token)
    snapshot = inspect(edit_id, play_token)
    observed = snapshot.get('current_version_codes') if isinstance(snapshot, dict) else None
    if not isinstance(observed, list) or any(type(value) is not int for value in observed):
        raise ValueError('Play edit inspection returned invalid version codes')
    if observed and max(observed) >= code:
        raise ValueError('Reserved version code is not newer than the current edit; reconcile and reserve another')
    bundle = upload(aab, number, environment, tool, cert, fingerprint, edit_id, play_token,
                    source_sha, run_id, gcs_token, temp_root)
    record(f'android-upload-complete/{code}.json',
           {'platform': 'android', 'environment': environment, 'sourceSha': source_sha, 'runId': run_id,
            'artifactSha256': bundle['sha256'], 'editId': edit_id}, gcs_token)
    track = assign(edit_id, environment, number, bundle['sha256'], play_token)
    result = commit(edit_id, environment, number, bundle['sha256'], [str(value) for value in track['version_codes']],
                    play_token, source_sha, run_id, gcs_token)
    return {'edit_id': edit_id, 'version_code': code, 'sha256': bundle['sha256'],
            'track': track['track'], 'commit': result}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('aab')
    parser.add_argument('--build-number', required=True)
    parser.add_argument('--environment', choices=('dev', 'ua'), required=True)
    parser.add_argument('--bundletool', required=True)
    parser.add_argument('--certificate', required=True)
    parser.add_argument('--certificate-sha256', required=True)
    args = parser.parse_args()
    result = release(args.aab, args.build_number, args.environment, args.bundletool, args.certificate,
                     args.certificate_sha256, os.environ.get('MOBILE_PLAY_ACCESS_TOKEN'),
                     os.environ.get('MOBILE_SOURCE_SHA'), os.environ.get('MOBILE_RUN_ID'),
                     os.environ.get('MOBILE_GCS_ACCESS_TOKEN'), os.environ.get('RUNNER_TEMP'),
                     os.environ.get('MOBILE_PLAY_LOCK_GENERATION'))
    print(json.dumps(result, sort_keys=True))
    if result['commit'].get('retryable_after_review'):
        committer.write_wait_receipt(os.environ.get('MOBILE_PLAY_WAIT_RECEIPT'), result['commit'],
                                     args.build_number, result['sha256'])
        raise SystemExit(75)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f'App Play release failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
