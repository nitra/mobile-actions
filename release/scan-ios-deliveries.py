#!/usr/bin/env python3
"""Find verified App iOS uploads that still need delivery."""

import importlib.util
import json
import os
import re
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location('play_retry_scan', Path(__file__).with_name('scan-play-retries.py'))
storage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(storage)
NAME = re.compile(r'ios-upload-attempts/([1-9][0-9]*)\.json')


def scan(token, *, listing=storage.list_objects, get=storage.resume.commit_api.gcs_get):
    """Return uploads with matching reservation and explicit successful-upload receipt."""
    pending, unresolved, seen = [], [], set()
    for name in listing(token, prefix='ios-upload-attempts/'):
        match = NAME.fullmatch(name)
        if not match or name in seen:
            raise ValueError('Invalid or duplicate iOS upload marker name')
        seen.add(name)
        number = match.group(1)
        if int(number) > 2_100_000_000:
            raise ValueError('iOS build number exceeds limit')
        item = get(name, token)
        if not isinstance(item, dict) or set(item) != {'platform', 'environment', 'sourceSha', 'runId', 'artifactSha256'}:
            unresolved.append(number)
            continue
        env, sha, run_id, digest = (item.get(key) for key in ('environment', 'sourceSha', 'runId', 'artifactSha256'))
        if (item.get('platform') != 'ios' or env not in ('dev', 'ua') or not isinstance(sha, str)
                or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', sha) or not isinstance(run_id, str)
                or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', run_id) or not isinstance(digest, str)
                or not re.fullmatch(r'[0-9a-f]{64}', digest)):
            unresolved.append(number)
            continue
        owner = {'platform': 'ios', 'environment': env, 'sourceSha': sha, 'runId': run_id}
        receipt = get(f'ios-delivery-complete/{number}.json', token)
        if (get(f'ios/{number}.json', token) != owner or get(f'ios-upload-complete/{number}.json', token) != item
                or (receipt is not None and receipt != item)):
            unresolved.append(number)
            continue
        if receipt is None:
            pending.append({'number': number, 'environment': env, 'sourceSha': sha, 'runId': run_id, 'sha256': digest})
    pending.sort(key=lambda item: int(item['number']))
    return {'pending': pending, 'unresolved': sorted(unresolved, key=int)}


if __name__ == '__main__':
    try:
        print(json.dumps(scan(os.environ.get('MOBILE_GCS_ACCESS_TOKEN')), sort_keys=True))
    except (OSError, ValueError, TypeError) as error:
        print(f'App iOS delivery scan failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
