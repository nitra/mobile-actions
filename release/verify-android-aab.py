#!/usr/bin/env python3
"""Check App configuration inside an AAB; signature validation is separate."""

import argparse
import json
import os
import re
import subprocess
import xml.etree.ElementTree as ET
import zipfile
import mobile_config

URLS = mobile_config.SERVER_URLS
APP_ID = mobile_config.APP_ID
FIREBASE_APP_ID = mobile_config.FIREBASE_ANDROID_APP_ID
ANDROID = '{http://schemas.android.com/apk/res/android}'
# Web code names these at runtime, so resource shrinking cannot see that use.
RUNTIME_RESOURCES = mobile_config.ANDROID_RUNTIME_RESOURCES


def bundletool(java, tool, bundle, *args):
    """Return bundletool output, failing if the tool cannot inspect the bundle."""
    command = [java, '-jar', tool, 'dump', *args, f'--bundle={bundle}']
    environment = dict(os.environ)
    for key in ('MOBILE_PLAY_ACCESS_TOKEN', 'MOBILE_GCS_ACCESS_TOKEN', 'MOBILE_RELEASE_ACCESS_TOKEN',
                'INFISICAL_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL'):
        environment.pop(key, None)
    return subprocess.run(command, check=True, text=True, capture_output=True, env=environment).stdout


def resource_value(output):
    """Accept only one unqualified string value, without configuration variants."""
    entries = [line.strip() for line in output.splitlines() if re.match(r'^\s*\([^)]*\) - ', line)]
    if len(entries) != 1:
        raise ValueError('Firebase resource must contain exactly one default string value')
    value = re.fullmatch(r'\(default\) - \[STR\] "([^"\n]*)"', entries[0])
    if not value:
        raise ValueError('Firebase resource must contain exactly one default string value')
    return value.group(1)


def verify_aab(path, environment, build_number, tool, java='java'):
    """Reject an AAB whose actual app, Firebase or Capacitor metadata differs."""
    if environment not in URLS:
        raise ValueError('environment must be dev or ua')
    if not re.fullmatch(r'[1-9][0-9]*', build_number) or int(build_number) > 2100000000:
        raise ValueError('build number must be a positive Android version code')

    manifest = ET.fromstring(bundletool(java, tool, path, 'manifest'))
    firebase_app = resource_value(bundletool(java, tool, path, 'resources', '--resource=string/google_app_id', '--values'))
    firebase_project = resource_value(bundletool(java, tool, path, 'resources', '--resource=string/project_id', '--values'))
    for name in RUNTIME_RESOURCES:
        output = bundletool(java, tool, path, 'resources', f'--resource={name}', '--values')
        if '[FILE]' not in output:
            raise ValueError(f'AAB lost the runtime resource {name}')
    with zipfile.ZipFile(path) as archive:
        config_path = 'base/assets/capacitor.config.json'
        if archive.namelist().count(config_path) != 1:
            raise ValueError('AAB must contain exactly one Capacitor configuration')
        capacitor = json.loads(archive.read(config_path))
        verify_web = mobile_config.WEB.get('mode') == 'bundled'
        if verify_web:
            from verify_bundled_web import verify_bundled
            verify_bundled(archive, 'base/assets/public/', capacitor, environment)

    expected = (
        ('package', manifest.get('package'), APP_ID),
        ('versionCode', manifest.get(ANDROID + 'versionCode'), build_number),
        ('versionName', manifest.get(ANDROID + 'versionName'), f'1.0.{build_number}'),
        ('Firebase google_app_id', firebase_app, FIREBASE_APP_ID),
        ('Firebase project_id', firebase_project, mobile_config.GCP_PROJECT),
        ('Capacitor appId', capacitor.get('appId'), APP_ID),
        *((('Capacitor server.url', capacitor.get('server', {}).get('url'), URLS[environment]),) if not verify_web else ()),
    )
    for name, actual, wanted in expected:
        if actual != wanted:
            raise ValueError(f'{name} does not match the expected {environment} configuration')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('aab')
    parser.add_argument('--environment', choices=URLS, required=True)
    parser.add_argument('--build-number', required=True)
    parser.add_argument('--bundletool', required=True)
    parser.add_argument('--java', default='java')
    args = parser.parse_args()
    verify_aab(args.aab, args.environment, args.build_number, args.bundletool, args.java)
    print('App AAB configuration verified; verify its signature separately')


if __name__ == '__main__':
    main()
