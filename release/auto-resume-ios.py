#!/usr/bin/env python3
"""Resume confirmed iOS uploads without uploading an IPA again."""

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location('ios_delivery_scan', HERE / 'scan-ios-deliveries.py')
scanner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scanner)


def resume_pending(environment, *, scan=scanner.scan, run=subprocess.run):
    result = scan(environment.get('MOBILE_GCS_ACCESS_TOKEN'))
    if not isinstance(result, dict) or set(result) != {'pending', 'unresolved'}:
        raise ValueError('Invalid iOS delivery scan result')
    if result['unresolved']:
        raise ValueError('Unresolved iOS upload markers require reconciliation')
    for item in result['pending']:
        child_env = dict(environment)
        child_env.update({'MOBILE_MOBILE_ENV': item['environment'], 'MOBILE_SOURCE_SHA': item['sourceSha'],
                          'MOBILE_RUN_ID': item['runId'], 'CI_BUILD_NUMBER': item['number'],
                          'MOBILE_IPA_SHA256': item['sha256']})

        def call(command, *, parse=False):
            outcome = run(command, env=child_env, capture_output=True, text=True, check=False)
            if outcome.returncode:
                raise ValueError(f"App iOS {item['number']} recovery failed; inspect store state and lock")
            return json.loads(outcome.stdout) if parse else None

        auth = ['node', str(HERE / 'ios-app-store-auth.mjs')]
        state = call([*auth, 'processing', '10' + item['number']], parse=True)
        if state.get('status') == 'WAITING':
            continue
        if state.get('status') != 'READY':
            raise ValueError(f"App iOS {item['number']} failed Apple processing or returned an invalid state")
        if item['environment'] == 'ua':
            call([sys.executable, str(HERE / 'with-ios-lock.py'), '--', 'node', str(HERE / 'release-ios-version.mjs')])
        else:
            call([*auth, 'assign-dev', '10' + item['number']])
            state = call([*auth, 'dev', '10' + item['number']], parse=True)
            if state.get('available_to_group') is not True:
                continue
            call([*auth, 'record-dev', item['number'], item['sha256']])
        print(f"App iOS {item['number']} delivery confirmed")


if __name__ == '__main__':
    try:
        resume_pending(os.environ)
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f'App iOS automatic resume failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
