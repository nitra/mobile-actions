#!/usr/bin/env python3
"""Resume only durable, verified Play review conflicts without another upload."""

import importlib.util
import os
import subprocess
import sys
from pathlib import Path

spec = importlib.util.spec_from_file_location('play_retry_scan', Path(__file__).with_name('scan-play-retries.py'))
scanner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scanner)


def resume_pending(environment, *, scan=scanner.scan, run=subprocess.run):
    """Use recorded source identity and reacquire the app lock for every retry."""
    token = environment.get('MOBILE_GCS_ACCESS_TOKEN')
    result = scan(token)
    if not isinstance(result, dict) or set(result) != {'pending', 'unresolved'}:
        raise ValueError('Invalid Play retry scan result')
    if result['unresolved']:
        raise ValueError('Unresolved Play commit markers require reconciliation')
    for item in result['pending']:
        child_env = dict(environment)
        child_env.update({'MOBILE_MOBILE_ENV': item['environment'], 'MOBILE_SOURCE_SHA': item['sourceSha'],
                          'MOBILE_RUN_ID': item['runId']})
        command = [sys.executable, str(Path(__file__).with_name('with-play-lock.py')), '--',
                   sys.executable, str(Path(__file__).with_name('resume-play-commit.py')),
                   '--environment', item['environment'], '--build-number', item['number'],
                   '--bundle-sha256', item['sha256']]
        outcome = run(command, env=child_env, capture_output=True, check=False)
        if outcome.returncode == 75:
            print(f"App Play {item['number']} still has changes in review")
        elif outcome.returncode == 0:
            print(f"App Play {item['number']} commit resumed")
        else:
            raise ValueError(f"App Play {item['number']} resume failed; reconcile lock and store state")


if __name__ == '__main__':
    try:
        resume_pending(os.environ)
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f'App Play automatic resume failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
