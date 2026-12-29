#!/usr/bin/env python3
"""Upload a verified App IPA once per reserved build number with Apple altool."""

import argparse
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
import mobile_config


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


metadata = load_module('mobile_ipa_metadata', 'verify-ios-ipa.py')
signature = load_module('mobile_ipa_signature', 'verify-ios-signature.py')
BUCKET = mobile_config.RESERVATIONS_BUCKET
API = 'https://storage.googleapis.com'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def storage_request(url, token, *, data=None):
    request = urllib.request.Request(url, data=data, headers={
        'Authorization': f'Bearer {token}', 'Content-Type': 'application/json',
    })
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        if error.code == 412:
            raise ValueError('Upload already attempted for this build; inspect Apple before choosing a new number') from error
        raise ValueError(f'Upload reservation request failed ({error.code})') from error


def claim_upload(number, environment, source_sha, run_id, artifact_sha, token, *, request=storage_request, platform='ios'):
    """Check the existing reservation then atomically consume one upload attempt."""
    if (not re.fullmatch(r'[1-9][0-9]*', number) or int(number) > 2_100_000_000
            or platform not in ('ios', 'android') or environment not in ('dev', 'ua') or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', source_sha)
            or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', run_id)
            or not re.fullmatch(r'[0-9a-f]{64}', artifact_sha) or not token or re.search(r'\s', token)):
        raise ValueError('Invalid upload reservation inputs')
    name = mobile_config.record_name(f'{platform}/{number}.json')
    expected = {'platform': platform, 'environment': environment, 'sourceSha': source_sha, 'runId': run_id}
    url = f'{API}/storage/v1/b/{BUCKET}/o/{urllib.parse.quote(name, safe="")}?alt=media'
    if request(url, token) != expected:
        raise ValueError('Mobile build reservation does not match this run')
    marker = mobile_config.record_name(f'{platform}-upload-attempts/{number}.json')
    query = urllib.parse.urlencode({'uploadType': 'media', 'name': marker, 'ifGenerationMatch': '0'})
    result = request(f'{API}/upload/storage/v1/b/{BUCKET}/o?{query}', token,
                     data=json.dumps({**expected, 'artifactSha256': artifact_sha}).encode())
    if result.get('name') != marker or not result.get('generation'):
        raise ValueError('Upload attempt could not be verified; do not retry this build number')


def record_upload(number, environment, source_sha, run_id, artifact_sha, token, *, request=storage_request):
    """Record altool success once; this does not establish Apple processing success."""
    if (not isinstance(number, str) or not re.fullmatch(r'[1-9][0-9]*', number) or int(number) > 2_100_000_000
            or environment not in ('dev', 'ua') or not isinstance(source_sha, str)
            or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', source_sha)
            or not isinstance(run_id, str) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', run_id)
            or not isinstance(artifact_sha, str) or not re.fullmatch(r'[0-9a-f]{64}', artifact_sha)
            or not isinstance(token, str) or not token or re.search(r'\s', token)):
        raise ValueError('Invalid upload completion marker inputs')
    name = mobile_config.record_name(f'ios-upload-complete/{number}.json')
    value = {'platform': 'ios', 'environment': environment, 'sourceSha': source_sha,
             'runId': run_id, 'artifactSha256': artifact_sha}
    query = urllib.parse.urlencode({'uploadType': 'media', 'name': name, 'ifGenerationMatch': '0'})
    result = request(f'{API}/upload/storage/v1/b/{BUCKET}/o?{query}', token, data=json.dumps(value).encode())
    if not isinstance(result, dict) or result.get('name') != name or not result.get('generation'):
        raise ValueError('Upload completion marker is uncertain; reconcile with Apple before retry')


def upload(ipa, number, environment, cert_sha, source_sha, run_id, token, credentials, temp_root, *,
           verify_metadata=metadata.verify_ipa, verify_signature=signature.verify_signature,
           claim=claim_upload, complete=record_upload, run=subprocess.run):
    """Validate an isolated copy, consume its attempt and invoke Apple altool."""
    if not isinstance(credentials, dict) or set(credentials) != {'issuer_id', 'key_id', 'private_key_p8'}:
        raise ValueError('Invalid Apple API key fields')
    issuer, key_id, pem = (credentials[key] for key in ('issuer_id', 'key_id', 'private_key_p8'))
    if (not isinstance(issuer, str) or not re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', issuer)
            or not isinstance(key_id, str) or not re.fullmatch(r'[A-Z0-9]{10}', key_id)
            or not isinstance(pem, str) or not pem.startswith('-----BEGIN PRIVATE KEY-----\n')):
        raise ValueError('Invalid Apple API key')
    if not temp_root or not Path(temp_root).is_dir():
        raise ValueError('RUNNER_TEMP must be an existing directory')
    source = Path(ipa)
    if not source.is_file() or source.stat().st_size > 2 * 1024 * 1024 * 1024:
        raise ValueError('Invalid IPA file')
    with tempfile.TemporaryDirectory(prefix='mobile-ios-upload-', dir=temp_root) as directory:
        root = Path(directory)
        asset = root / 'App.ipa'
        shutil.copyfile(source, asset)
        os.chmod(asset, 0o600)
        hasher = hashlib.sha256()
        with asset.open('rb') as binary:
            for block in iter(lambda: binary.read(1024 * 1024), b''):
                hasher.update(block)
        digest = hasher.hexdigest()
        verify_metadata(asset, environment, number)
        verify_signature(asset, cert_sha)
        keys = root / 'private_keys'
        keys.mkdir(mode=0o700)
        descriptor = os.open(keys / f'AuthKey_{key_id}.p8', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, 'w') as private_key:
            private_key.write(pem)
        child_env = dict(os.environ)
        for name in ('MOBILE_GCS_ACCESS_TOKEN', 'MOBILE_RELEASE_ACCESS_TOKEN', 'MOBILE_ASC_TOKEN'):
            child_env.pop(name, None)
        child_env['API_PRIVATE_KEYS_DIR'] = str(keys)
        try:
            run(['xcrun', 'altool', '--validate-app', str(asset), '--api-key', key_id,
                 '--api-issuer', issuer], cwd=root, env=child_env, capture_output=True, check=True, timeout=1800)
        except (OSError, subprocess.SubprocessError) as error:
            raise ValueError('Apple IPA validation did not complete successfully') from error
        claim(number, environment, source_sha, run_id, digest, token)
        try:
            run(['xcrun', 'altool', '--upload-app', '-f', str(asset), '--api-key', key_id,
                 '--api-issuer', issuer], cwd=root, env=child_env, capture_output=True, check=True, timeout=1800)
        except (OSError, subprocess.SubprocessError) as error:
            raise ValueError('Apple upload result may be uncertain; inspect Apple before using a new build') from error
        complete(number, environment, source_sha, run_id, digest, token)
    return digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ipa')
    parser.add_argument('--build-number', required=True)
    parser.add_argument('--environment', choices=('dev', 'ua'), required=True)
    args = parser.parse_args()
    credentials = json.load(sys.stdin)
    digest = upload(args.ipa, args.build_number, args.environment, os.environ.get('MOBILE_IOS_CERT_SHA256', ''),
                    os.environ.get('MOBILE_SOURCE_SHA', ''), os.environ.get('MOBILE_RUN_ID', ''),
                    os.environ.get('MOBILE_GCS_ACCESS_TOKEN', ''), credentials, os.environ.get('RUNNER_TEMP'))
    print(f'Apple upload tool returned exit code 0 for IPA SHA-256 {digest}; verify receipt and processing in App Store Connect')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, json.JSONDecodeError) as error:
        print(f'App IPA upload failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
