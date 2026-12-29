#!/usr/bin/env python3
"""Assign an exact processed App build to internal TestFlight group and verify the result."""

import argparse
import importlib.util
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

spec = importlib.util.spec_from_file_location('inspect_ios_build', Path(__file__).with_name('inspect-ios-build.py'))
inspector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inspector)


def add_group(build_id, group_id, token):
    """Send one request without redirecting the bearer token."""
    url = inspector.api.API + f'/v1/builds/{build_id}/relationships/betaGroups'
    data = json.dumps({'data': [{'type': 'betaGroups', 'id': group_id}]}).encode()
    request = urllib.request.Request(url, data=data, method='POST', headers={
        'Authorization': f'Bearer {token}', 'Content-Type': 'application/json', 'Accept': 'application/json',
    })
    try:
        with urllib.request.build_opener(inspector.api.NoRedirect()).open(request, timeout=30) as response:
            if response.status != 204:
                raise ValueError(f'Unexpected App Store Connect response ({response.status})')
    except urllib.error.HTTPError as error:
        raise ValueError(f'App Store Connect assignment failed ({error.code})') from error


def assign(version, token, *, inspect=inspector.inspect, post=add_group):
    """Assign once and reconcile actual membership after success or uncertain transport."""
    before = inspect(version, 'dev', token)
    if before['processing_state'] != 'VALID' or before['expired']:
        raise ValueError('App build is not processed or has expired')
    if before['build_in_group']:
        return before
    try:
        post(before['build_id'], before['group_id'], token)
    except (OSError, TimeoutError):
        # A transport failure does not establish whether Apple applied the change.
        after = inspect(version, 'dev', token)
        if after['build_id'] == before['build_id'] and after['group_id'] == before['group_id'] and after['build_in_group']:
            return after
        raise ValueError('Assignment result uncertain; inspect App Store Connect before retry') from None
    after = inspect(version, 'dev', token)
    if after['build_id'] != before['build_id'] or after['group_id'] != before['group_id'] or not after['build_in_group']:
        raise ValueError('Assignment not yet verified; inspect App Store Connect before retry')
    return after


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-version', required=True)
    args = parser.parse_args()
    print(json.dumps(assign(args.build_version, os.environ.get('MOBILE_ASC_TOKEN')), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f'App TestFlight assignment failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
