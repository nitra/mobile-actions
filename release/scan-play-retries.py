#!/usr/bin/env python3
"""Find durable App Play review conflicts eligible for a safe resume."""

import importlib.util
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path

spec = importlib.util.spec_from_file_location('play_resume', Path(__file__).with_name('resume-play-commit.py'))
resume = importlib.util.module_from_spec(spec)
spec.loader.exec_module(resume)
storage = resume.commit_api.storage
NAME = re.compile(r'android-commit-attempts/([1-9][0-9]*)/([1-9][0-9]*)(-not-committed|-committed)?\.json')


def list_objects(token, *, prefix='android-commit-attempts/'):
    """List every commit marker; reject malformed pages or pagination loops."""
    if not isinstance(token, str) or not token or re.search(r'\s', token):
        raise ValueError('Missing GCS access token')
    if prefix not in ('android-commit-attempts/', 'ios-upload-attempts/'):
        raise ValueError('Invalid App marker prefix')
    base = f'{storage.API}/storage/v1/b/{storage.BUCKET}/o'
    page, seen = None, set()
    opener = urllib.request.build_opener(resume.api.NoRedirect())
    for _ in range(10000):
        physical_prefix = storage.mobile_config.record_name(prefix + 'placeholder')[:-len('placeholder')]
        query = {'prefix': physical_prefix, 'fields': 'items(name),nextPageToken'}
        if page:
            query['pageToken'] = page
        request = urllib.request.Request(base + '?' + urllib.parse.urlencode(query),
                                         headers={'Authorization': f'Bearer {token}'})
        with opener.open(request, timeout=30) as response:
            result = json.load(response)
        if not isinstance(result, dict) or not isinstance(result.get('items', []), list):
            raise ValueError('Invalid GCS marker listing')
        for item in result.get('items', []):
            if not isinstance(item, dict) or not isinstance(item.get('name'), str):
                raise ValueError('Invalid GCS marker entry')
            name = item['name']
            if not name.startswith(physical_prefix):
                raise ValueError('GCS marker outside requested prefix')
            yield prefix + name[len(physical_prefix):]
        page = result.get('nextPageToken')
        if page is None:
            return
        if not isinstance(page, str) or not page or len(page) > 4096 or page in seen:
            raise ValueError('Invalid GCS pagination token')
        seen.add(page)
    raise ValueError('Too many GCS marker pages')


def scan(token, *, listing=list_objects, get=resume.commit_api.gcs_get, verify=resume.latest_safe_attempt):
    """Return only conflicts whose full reservation and prior attempts are consistent."""
    groups = {}
    for name in listing(token):
        match = NAME.fullmatch(name)
        if not match:
            raise ValueError('Unexpected Play commit marker name')
        number, sequence, kind = match.groups()
        resume.api.version_code(number)
        if int(sequence) > 1000:
            raise ValueError('Play commit attempt count exceeds limit')
        groups.setdefault(number, {}).setdefault(int(sequence), set()).add(kind or 'attempt')
    pending, unresolved = [], []
    for number, attempts in sorted(groups.items(), key=lambda item: int(item[0])):
        sequence = max(attempts)
        kinds = attempts[sequence]
        if set(attempts) != set(range(1, sequence + 1)) or 'attempt' not in kinds or len(kinds) > 2:
            unresolved.append(number)
            continue
        base = f'android-commit-attempts/{number}/{sequence}'
        item = get(base + '.json', token)
        if not isinstance(item, dict):
            unresolved.append(number)
            continue
        if '-committed' in kinds:
            if get(base + '-committed.json', token) != {'editId': item.get('editId')}:
                unresolved.append(number)
            continue
        if '-not-committed' not in kinds:
            unresolved.append(number)
            continue
        env, sha, run_id, digest = (item.get(key) for key in ('environment', 'sourceSha', 'runId', 'artifactSha256'))
        if (env not in ('dev', 'ua') or not isinstance(sha, str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', sha)
                or not isinstance(run_id, str) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', run_id)
                or not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)):
            unresolved.append(number)
            continue
        try:
            verify(number, env, sha, run_id, digest, token, get=get)
        except ValueError:
            unresolved.append(number)
            continue
        pending.append({'number': number, 'environment': env, 'sourceSha': sha, 'runId': run_id, 'sha256': digest})
    return {'pending': pending, 'unresolved': unresolved}


if __name__ == '__main__':
    try:
        print(json.dumps(scan(os.environ.get('MOBILE_GCS_ACCESS_TOKEN')), sort_keys=True))
    except (OSError, ValueError, TypeError) as error:
        print(f'App Play retry scan failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
