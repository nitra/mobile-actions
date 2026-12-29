#!/usr/bin/env python3
"""Inspect an exact App build's TestFlight or App Store state without mutation."""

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


def resource_id(resource):
    value = resource.get('id') if isinstance(resource, dict) else None
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9-]+', value):
        raise ValueError('Invalid App Store Connect resource ID')
    return value


def inspect(version, environment, token, fetch=api.get_json):
    if environment not in ('dev', 'ua') or not isinstance(version, str):
        raise ValueError('Invalid inspection arguments')
    number = api.number_from_build(version)
    if not token or re.search(r'[\r\n]', token):
        raise ValueError('Missing App Store Connect token')
    apps = list(api.pages(f'/v1/apps?filter%5BbundleId%5D={mobile_config.APP_ID}&fields%5Bapps%5D=bundleId&limit=200', token, fetch))
    if len(apps) != 1 or apps[0].get('attributes', {}).get('bundleId') != api.BUNDLE_ID:
        raise ValueError('Expected exactly one App app')
    app_id = resource_id(apps[0])
    builds = list(api.pages(f'/v1/apps/{app_id}/builds?fields%5Bbuilds%5D=version,processingState,expired&limit=200', token, fetch))
    matches = [build for build in builds if build.get('attributes', {}).get('version') == version]
    if len(matches) != 1:
        raise ValueError('Expected exactly one matching App build')
    build = matches[0]
    build_id = resource_id(build)
    attributes = build['attributes']
    if not isinstance(attributes.get('processingState'), str) or not isinstance(attributes.get('expired'), bool):
        raise ValueError('Missing build processing state')
    result = {'bundle_id': api.BUNDLE_ID, 'app_id': app_id, 'build_version': version, 'build_id': build_id,
              'processing_state': attributes['processingState'], 'expired': attributes['expired'],
              'environment': environment}
    if environment == 'dev':
        groups = list(api.pages(f'/v1/apps/{app_id}/betaGroups?fields%5BbetaGroups%5D=name,isInternalGroup,hasAccessToAllBuilds&limit=200', token, fetch))
        groups = [group for group in groups if group.get('attributes', {}).get('name') == mobile_config.TESTFLIGHT_GROUP]
        if len(groups) != 1 or groups[0].get('attributes', {}).get('isInternalGroup') is not True:
            raise ValueError('Expected exactly one internal TestFlight group group')
        group_id = resource_id(groups[0])
        group_builds = list(api.pages(f'/v1/betaGroups/{group_id}/builds?fields%5Bbuilds%5D=version&limit=200', token, fetch))
        detail = fetch(api.API + f'/v1/builds/{build_id}/buildBetaDetail?fields%5BbuildBetaDetails%5D=internalBuildState', token)
        state = detail.get('data', {}).get('attributes', {}).get('internalBuildState')
        if not isinstance(state, str):
            raise ValueError('Missing internal beta state')
        in_group = any(resource_id(item) == build_id for item in group_builds)
        result.update({'group': mobile_config.TESTFLIGHT_GROUP, 'group_id': group_id, 'build_in_group': in_group,
                       'internal_beta_state': state,
                       'available_to_group': in_group and attributes['processingState'] == 'VALID'
                       and not attributes['expired'] and state == 'IN_BETA_TESTING'})
    else:
        response = fetch(api.API + f'/v1/builds/{build_id}/appStoreVersion?fields%5BappStoreVersions%5D=versionString,appVersionState,releaseType,downloadable', token)
        store_version = response.get('data')
        if store_version is None:
            result['app_store_version'] = None
        else:
            store_attributes = store_version.get('attributes', {})
            required = ('versionString', 'appVersionState', 'releaseType', 'downloadable')
            if (store_attributes.get('versionString') != f'1.0.{number}'
                    or not isinstance(store_attributes.get('appVersionState'), str)
                    or not isinstance(store_attributes.get('releaseType'), str)
                    or not isinstance(store_attributes.get('downloadable'), bool)):
                raise ValueError('Invalid or mismatched App Store version state')
            result['app_store_version'] = {'id': resource_id(store_version), **{key: store_attributes[key] for key in required}}
        # Store state and downloadable do not prove availability in every territory or on a device.
        result['device_availability_verified'] = False
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--build-version', required=True)
    parser.add_argument('--environment', choices=('dev', 'ua'), required=True)
    args = parser.parse_args()
    print(json.dumps(inspect(args.build_version, args.environment, os.environ.get('MOBILE_ASC_TOKEN')), sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f'App iOS inspection failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
