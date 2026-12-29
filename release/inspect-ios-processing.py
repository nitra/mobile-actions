#!/usr/bin/env python3
"""Read App iOS upload and build processing state without changing the store."""

import argparse
import importlib.util
import json
import os
import re
import sys
from pathlib import Path
import mobile_config

spec = importlib.util.spec_from_file_location('ios_store_floor', Path(__file__).with_name('ios-store-floor.py'))
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)


def inspect(version, token, fetch=api.get_json):
    """Classify one App build as waiting, ready, or failed for release orchestration."""
    api.number_from_build(version)
    if not isinstance(token, str) or not token or re.search(r'[\r\n]', token):
        raise ValueError('Missing App Store Connect token')
    apps = list(api.pages(f'/v1/apps?filter%5BbundleId%5D={mobile_config.APP_ID}&fields%5Bapps%5D=bundleId&limit=200', token, fetch))
    if len(apps) != 1 or apps[0].get('attributes', {}).get('bundleId') != api.BUNDLE_ID:
        raise ValueError('Expected exactly one App app')
    app_id = apps[0].get('id')
    if not isinstance(app_id, str) or not re.fullmatch(r'[A-Za-z0-9-]+', app_id):
        raise ValueError('Invalid App app ID')
    builds = list(api.pages(f'/v1/apps/{app_id}/builds?fields%5Bbuilds%5D=version,processingState,expired&limit=200', token, fetch))
    uploads = list(api.pages(f'/v1/apps/{app_id}/buildUploads?fields%5BbuildUploads%5D=cfBundleVersion,state,platform&limit=200', token, fetch))
    builds = [item for item in builds if item.get('attributes', {}).get('version') == version]
    uploads = [item for item in uploads if item.get('attributes', {}).get('cfBundleVersion') == version
               and item.get('attributes', {}).get('platform') == 'IOS']
    if len(builds) > 1 or len(uploads) > 1:
        raise ValueError('Ambiguous App build or upload; reconcile before continuing')
    upload_state = None
    if uploads:
        state = uploads[0].get('attributes', {}).get('state')
        upload_state = state.get('state') if isinstance(state, dict) else None
        if upload_state not in ('AWAITING_UPLOAD', 'PROCESSING', 'FAILED', 'COMPLETE'):
            raise ValueError('Invalid Apple upload state')
    build_state = None
    if builds:
        attributes = builds[0].get('attributes', {})
        build_state, expired = attributes.get('processingState'), attributes.get('expired')
        if build_state not in ('PROCESSING', 'FAILED', 'INVALID', 'VALID') or not isinstance(expired, bool):
            raise ValueError('Invalid Apple build state')
        if expired:
            raise ValueError('App build is expired')
    if upload_state == 'FAILED' or build_state in ('FAILED', 'INVALID'):
        status = 'FAILED'
    elif build_state == 'VALID' and upload_state in (None, 'COMPLETE'):
        status = 'READY'
    else:
        status = 'WAITING'
    return {'version': version, 'status': status, 'upload_state': upload_state, 'build_state': build_state}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-version', required=True)
    args = parser.parse_args()
    print(json.dumps(inspect(args.build_version, os.environ.get('MOBILE_ASC_TOKEN')), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f'App iOS processing inspection failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
