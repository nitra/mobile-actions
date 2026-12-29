#!/usr/bin/env python3
"""Serialize App iOS production mutations with a non-expiring GCS lock."""

import argparse
from functools import partial
import importlib.util
import os
import re
import subprocess
import sys
from pathlib import Path
import mobile_config

spec = importlib.util.spec_from_file_location('mobile_play_lock', Path(__file__).with_name('with-play-lock.py'))
storage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(storage)
BUCKET = mobile_config.IOS_LOCK_BUCKET
if mobile_config.SHARED:
    storage.acquire = partial(storage.acquire, lock=mobile_config.lock_name('ios'))
    storage.release = partial(storage.release, lock=mobile_config.lock_name('ios'))


def locked_run(command, token, owner, *, acquire=storage.acquire, release=storage.release,
               run=subprocess.run, env=None):
    """Keep the lock after errors because a store mutation may already have happened."""
    if (not isinstance(command, list) or not command or not all(isinstance(arg, str) and arg for arg in command)
            or not isinstance(token, str) or not token or re.search(r'\s', token)
            or not isinstance(owner, dict) or set(owner) != {'environment', 'sourceSha', 'runId'}
            or owner['environment'] != 'ua'
            or not isinstance(owner['sourceSha'], str) or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', owner['sourceSha'])
            or not isinstance(owner['runId'], str) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', owner['runId'])):
        raise ValueError('Invalid iOS production lock arguments')
    generation = acquire(token, owner, bucket=BUCKET)
    child_env = dict(os.environ if env is None else env)
    child_env.pop('MOBILE_IOS_LOCK_ACCESS_TOKEN', None)
    child_env['MOBILE_IOS_LOCK_GENERATION'] = generation
    result = run(command, env=child_env, check=False)
    if result.returncode != 0:
        raise ValueError(f'iOS release exited {result.returncode}; lock retained for reconciliation')
    release(token, generation, bucket=BUCKET)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    locked_run(command, os.environ.get('MOBILE_IOS_LOCK_ACCESS_TOKEN'), {
        'environment': os.environ.get('MOBILE_ENV'),
        'sourceSha': os.environ.get('MOBILE_SOURCE_SHA'),
        'runId': os.environ.get('MOBILE_RUN_ID'),
    })
    print('App iOS production lock released after successful child completion')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError) as error:
        print(f'App iOS production lock failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
