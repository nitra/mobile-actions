#!/usr/bin/env python3
"""Upload a verified App AAB once to an existing Play edit, without committing it."""

import argparse
import hashlib
import http.client
import importlib.util
import json
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path
import mobile_config


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


metadata = load_module('mobile_aab_metadata', 'verify-android-aab.py')
signature = load_module('mobile_aab_signature', 'verify-android-signature.py')
reservations = load_module('mobile_upload_reservations', 'upload-ios-ipa.py')
HOST = 'androidpublisher.googleapis.com'


def play_request(host, path, method, headers, *, asset=None, offset=0):
    """Send one request without redirecting credentials; stream the file from offset."""
    connection = http.client.HTTPSConnection(host, timeout=180)
    try:
        connection.putrequest(method, path)
        for name, value in headers.items():
            connection.putheader(name, value)
        connection.endheaders()
        if asset is not None:
            with asset.open('rb') as binary:
                binary.seek(offset)
                for block in iter(lambda: binary.read(1024 * 1024), b''):
                    connection.send(block)
        response = connection.getresponse()
        data = response.read(1024 * 1024 + 1)
        if len(data) > 1024 * 1024:
            raise ValueError('Play upload response exceeded limit')
        return response.status, {key.lower(): value for key, value in response.getheaders()}, data
    finally:
        connection.close()


def session_location(location, expected_path):
    """Accept only the documented Google hosts and the exact App edit endpoint."""
    if not isinstance(location, str) or len(location) > 4096 or re.search(r'[\r\n]', location):
        raise ValueError('Invalid Play upload session')
    url = urllib.parse.urlsplit(location)
    params = urllib.parse.parse_qs(url.query, keep_blank_values=True)
    ids = params.get('upload_id', [])
    if (url.scheme != 'https' or url.netloc not in ('androidpublisher.googleapis.com', 'www.googleapis.com')
            or url.path != expected_path or url.fragment or len(ids) != 1 or not ids[0] or len(ids[0]) > 1024):
        raise ValueError('Unexpected Play upload session endpoint')
    return url.netloc, url.path + '?' + url.query


def acknowledged_offset(headers, total, previous):
    value = headers.get('range')
    if value is None:
        offset = 0
    else:
        match = re.fullmatch(r'bytes=0-([0-9]+)', value)
        if not match:
            raise ValueError('Invalid Play upload range')
        offset = int(match[1]) + 1
    if offset < previous or offset > total:
        raise ValueError('Play upload range is inconsistent')
    return offset


def send_bundle(edit_id, asset, token, *, request=play_request, sleep=time.sleep):
    """Resume interrupted uploads by querying the same bounded Google session."""
    total = asset.stat().st_size
    if total < 1:
        raise ValueError('Empty Android bundle')
    endpoint = f'/upload/androidpublisher/v3/applications/{mobile_config.APP_ID}/edits/{edit_id}/bundles'
    common = {'Authorization': f'Bearer {token}'}
    init_headers = {**common, 'Content-Length': '0', 'X-Upload-Content-Type': 'application/octet-stream',
                    'X-Upload-Content-Length': str(total)}
    for attempt in range(4):
        try:
            status, headers, _data = request(HOST, endpoint + '?uploadType=resumable', 'POST', init_headers)
        except (OSError, http.client.HTTPException):
            status, headers = 503, {}
        if status == 200:
            break
        if status < 500 or attempt == 3:
            raise ValueError(f'Play upload session could not be started ({status})')
        sleep(min(2 ** attempt, 8))
    host, path = session_location(headers.get('location'), endpoint)
    offset = 0
    need_status = False
    failures = 0
    for _step in range(100):
        headers = {**common, 'Content-Length': '0', 'Content-Range': f'bytes */{total}'}
        if not need_status and offset < total:
            headers = {**common, 'Content-Length': str(total - offset), 'Content-Type': 'application/octet-stream',
                       'Content-Range': f'bytes {offset}-{total - 1}/{total}'}
        try:
            status, response_headers, data = request(host, path, 'PUT', headers,
                                                     asset=asset if not need_status and offset < total else None,
                                                     offset=offset)
        except (OSError, http.client.HTTPException):
            status, response_headers, data = 503, {}, b''
        if status in (200, 201):
            return json.loads(data)
        if status == 308:
            next_offset = acknowledged_offset(response_headers, total, offset)
            failures = failures + 1 if next_offset == offset else 0
            offset = next_offset
            need_status = offset == total
        elif 500 <= status <= 599:
            failures += 1
            need_status = True
        else:
            raise ValueError(f'Play upload session returned HTTP {status}; inspect edit before retry')
        if failures > 6:
            raise ValueError('Play upload session made no progress; inspect edit before retry')
        if failures:
            sleep(min(2 ** (failures - 1), 30))
    raise ValueError('Play upload exceeded recovery limit; inspect edit before retry')


def upload(aab, number, environment, tool, cert, fingerprint, edit_id, play_token,
           source_sha, run_id, gcs_token, temp_root, *, verify_metadata=metadata.verify_aab,
           verify_signature=signature.verify_signature, claim=reservations.claim_upload, send=send_bundle):
    """Validate the exact bundle, reserve its upload attempt and verify Google's response."""
    if (not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', edit_id or '') or not play_token
            or re.search(r'\s', play_token) or not temp_root or not Path(temp_root).is_dir()):
        raise ValueError('Invalid Play edit, token or runner directory')
    source = Path(aab)
    if not source.is_file() or source.stat().st_size > 2 * 1024 * 1024 * 1024:
        raise ValueError('Invalid Android bundle')
    with tempfile.TemporaryDirectory(prefix='mobile-android-upload-', dir=temp_root) as directory:
        asset = Path(directory) / 'App.aab'
        shutil.copyfile(source, asset)
        os.chmod(asset, 0o600)
        hasher = hashlib.sha256()
        with asset.open('rb') as binary:
            for block in iter(lambda: binary.read(1024 * 1024), b''):
                hasher.update(block)
        digest = hasher.hexdigest()
        verify_metadata(asset, environment, number, tool)
        verify_signature(asset, cert, fingerprint)
        claim(number, environment, source_sha, run_id, digest, gcs_token, platform='android')
        try:
            result = send(edit_id, asset, play_token)
        except (OSError, http.client.HTTPException, ValueError) as error:
            raise ValueError('Play upload result may be uncertain; inspect edit before retry') from error
        if (not isinstance(result, dict) or type(result.get('versionCode')) is not int
                or result['versionCode'] != int(number) or result.get('sha256') != digest):
            raise ValueError('Play upload response does not match the bundle; inspect edit before retry')
    return {'versionCode': int(number), 'sha256': digest, 'edit_id': edit_id, 'committed': False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('aab')
    parser.add_argument('--build-number', required=True)
    parser.add_argument('--environment', choices=('dev', 'ua'), required=True)
    parser.add_argument('--bundletool', required=True)
    parser.add_argument('--certificate', required=True)
    parser.add_argument('--certificate-sha256', required=True)
    parser.add_argument('--edit-id', required=True)
    args = parser.parse_args()
    print(json.dumps(upload(args.aab, args.build_number, args.environment, args.bundletool, args.certificate,
                            args.certificate_sha256, args.edit_id, os.environ.get('MOBILE_PLAY_ACCESS_TOKEN'),
                            os.environ.get('MOBILE_SOURCE_SHA', ''), os.environ.get('MOBILE_RUN_ID', ''),
                            os.environ.get('MOBILE_GCS_ACCESS_TOKEN', ''), os.environ.get('RUNNER_TEMP')), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError) as error:
        print(f'App Android upload failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
