#!/usr/bin/env python3
"""Run one Play release under a non-expiring, generation-checked GCS lock."""

import argparse
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
import mobile_config

API = 'https://storage.googleapis.com'
BUCKET = mobile_config.PLAY_LOCK_BUCKET
LOCK = mobile_config.lock_name('android')

spec = importlib.util.spec_from_file_location('commit_play_edit', Path(__file__).with_name('commit-play-edit.py'))
commit_api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(commit_api)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def acquire(token, owner, *, bucket=BUCKET, lock=LOCK):
    if bucket not in (BUCKET, mobile_config.IOS_LOCK_BUCKET):
        raise ValueError('Invalid App lock bucket')
    query = urllib.parse.urlencode({'uploadType': 'media', 'name': lock, 'ifGenerationMatch': '0'})
    request = urllib.request.Request(f'{API}/upload/storage/v1/b/{bucket}/o?{query}',
                                     data=json.dumps(owner).encode(), method='POST', headers={
                                         'Authorization': f'Bearer {token}', 'Content-Type': 'application/json',
                                     })
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        if error.code == 412:
            raise ValueError('App store lock already exists; inspect its owner before retry') from error
        raise ValueError(f'App store lock acquisition failed ({error.code})') from error
    except (OSError, ValueError) as error:
        raise ValueError('App store lock acquisition is uncertain; inspect the lock before retry') from error
    generation = result.get('generation') if isinstance(result, dict) else None
    if not isinstance(result, dict) or result.get('name') != lock or not isinstance(generation, str) or not re.fullmatch(r'[1-9][0-9]*', generation):
        raise ValueError('App store lock acquisition is uncertain; inspect the lock before retry')
    return generation


def release(token, generation, *, bucket=BUCKET, lock=LOCK):
    if bucket not in (BUCKET, mobile_config.IOS_LOCK_BUCKET):
        raise ValueError('Invalid App lock bucket')
    query = urllib.parse.urlencode({'ifGenerationMatch': generation})
    name = urllib.parse.quote(lock, safe='')
    request = urllib.request.Request(f'{API}/storage/v1/b/{bucket}/o/{name}?{query}', method='DELETE',
                                     headers={'Authorization': f'Bearer {token}'})
    try:
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=30) as response:
            if response.status != 204:
                raise ValueError('Unexpected App store lock release response')
    except urllib.error.HTTPError as error:
        raise ValueError(f'App store lock release failed ({error.code}); inspect ownership') from error
    except OSError as error:
        raise ValueError('App store lock release is uncertain; inspect ownership') from error



def verified_review_wait(receipt, owner, token, *, get=commit_api.gcs_get):
    """Accept only a fresh receipt backed by matching durable non-commit records."""
    if not isinstance(token, str) or not token or re.search(r'\s', token):
        return False
    try:
        data = json.loads(Path(receipt).read_text())
    except (OSError, ValueError):
        return False
    if not isinstance(data, dict) or set(data) != {'marker', 'editId', 'number', 'artifactSha256'}:
        return False
    number, marker = data['number'], data['marker']
    digest, edit = data['artifactSha256'], data['editId']
    if (not isinstance(number, str) or not re.fullmatch(r'[1-9][0-9]*', number)
            or not isinstance(marker, str) or not re.fullmatch(r'android-commit-attempts/' + number + r'/[1-9][0-9]*', marker)
            or not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)
            or not isinstance(edit, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', edit)):
        return False
    expected = {'platform': 'android', 'environment': owner['environment'], 'sourceSha': owner['sourceSha'],
                'runId': owner['runId'], 'artifactSha256': digest, 'editId': edit}
    attempt = get(f'{marker}.json', token)
    return (isinstance(attempt, dict) and set(attempt) == set(expected) | {'versionCodes'}
            and all(attempt.get(key) == value for key, value in expected.items())
            and isinstance(attempt['versionCodes'], list) and bool(attempt['versionCodes'])
            and all(type(code) is int and code > 0 for code in attempt['versionCodes'])
            and sorted(set(attempt['versionCodes'])) == attempt['versionCodes']
            and int(number) in attempt['versionCodes'] and max(attempt['versionCodes']) == int(number)
            and get(f'{marker}-not-committed.json', token) == {'reason': 'CHANGES_ALREADY_IN_REVIEW'})


def locked_run(command, token, owner, *, acquire_lock=acquire, release_lock=release, run=subprocess.run,
               verify_wait=verified_review_wait, env=None):
    """Release after success or a durably verified non-commit review conflict."""
    if (not isinstance(command, list) or not command or not all(isinstance(arg, str) and arg for arg in command)
            or not isinstance(token, str) or not token or re.search(r'\s', token)
            or not isinstance(owner, dict) or set(owner) != {'environment', 'sourceSha', 'runId'}
            or owner['environment'] not in ('dev', 'ua')
            or not isinstance(owner['sourceSha'], str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', owner['sourceSha'])
            or not isinstance(owner['runId'], str) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', owner['runId'])):
        raise ValueError('Invalid Play lock arguments')
    generation = acquire_lock(token, owner)
    child_env = dict(os.environ if env is None else env)
    child_env.pop('MOBILE_PLAY_LOCK_ACCESS_TOKEN', None)
    child_env['MOBILE_PLAY_LOCK_GENERATION'] = generation
    with tempfile.TemporaryDirectory(prefix='mobile-play-wait-') as directory:
        receipt = str(Path(directory) / 'receipt.json')
        child_env['MOBILE_PLAY_WAIT_RECEIPT'] = receipt
        result = run(command, env=child_env, check=False)
        if result.returncode == 75 and verify_wait(receipt, owner, child_env.get('MOBILE_GCS_ACCESS_TOKEN')):
            release_lock(token, generation)
            return 75
        if result.returncode != 0:
            raise ValueError(f'Play release exited {result.returncode}; lock retained for reconciliation')
        release_lock(token, generation)
        return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    status = locked_run(command, os.environ.get('MOBILE_PLAY_LOCK_ACCESS_TOKEN'), {
        'environment': os.environ.get('MOBILE_ENV'),
        'sourceSha': os.environ.get('MOBILE_SOURCE_SHA'),
        'runId': os.environ.get('MOBILE_RUN_ID'),
    })
    if status == 75:
        print('App Play lock released; retry after the current review completes')
        raise SystemExit(75)
    print('App Play lock released after the child completed')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError) as error:
        print(f'App Play lock failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
