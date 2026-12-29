#!/usr/bin/env python3
"""Check App configuration inside an IPA; signature validation is separate."""

import argparse
import json
import plistlib
import re
import zipfile
import mobile_config

URLS = mobile_config.SERVER_URLS
BUNDLE_ID = mobile_config.APP_ID
FIREBASE_APP_ID = mobile_config.FIREBASE_IOS_APP_ID


def verify_ipa(path, environment, build_number):
    """Reject an IPA whose actual app, Firebase or Capacitor metadata differs."""
    if environment not in URLS:
        raise ValueError('environment must be dev or ua')
    if not re.fullmatch(r'[1-9][0-9]*', build_number):
        raise ValueError('build number must be a positive decimal integer')

    with zipfile.ZipFile(path) as archive:
        files = archive.namelist()
        apps = [name for name in files if re.fullmatch(r'Payload/[^/]+\.app/Info\.plist', name)]
        if len(apps) != 1:
            raise ValueError('IPA must contain exactly one top-level app Info.plist')
        prefix = apps[0][:-len('Info.plist')]

        def read_unique(name):
            target = prefix + name
            if files.count(target) != 1:
                raise ValueError(f'IPA must contain exactly one {name}')
            return archive.read(target)

        info = plistlib.loads(read_unique('Info.plist'))
        firebase = plistlib.loads(read_unique('GoogleService-Info.plist'))
        capacitor = json.loads(read_unique('capacitor.config.json'))
        verify_web = mobile_config.WEB.get('mode') == 'bundled'
        if verify_web:
            from verify_bundled_web import verify_bundled
            verify_bundled(archive, prefix + 'public/', capacitor, environment)

    expected = (
        ('CFBundleIdentifier', info.get('CFBundleIdentifier'), BUNDLE_ID),
        ('CFBundleShortVersionString', info.get('CFBundleShortVersionString'), f'1.0.{build_number}'),
        ('CFBundleVersion', info.get('CFBundleVersion'), f'10{build_number}'),
        ('Firebase BUNDLE_ID', firebase.get('BUNDLE_ID'), BUNDLE_ID),
        ('Firebase PROJECT_ID', firebase.get('PROJECT_ID'), mobile_config.GCP_PROJECT),
        ('Firebase GOOGLE_APP_ID', firebase.get('GOOGLE_APP_ID'), FIREBASE_APP_ID),
        ('Capacitor appId', capacitor.get('appId'), BUNDLE_ID),
        *((('Capacitor server.url', capacitor.get('server', {}).get('url'), URLS[environment]),) if not verify_web else ()),
    )
    for name, actual, wanted in expected:
        if actual != wanted:
            raise ValueError(f'{name} does not match the expected {environment} configuration')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ipa')
    parser.add_argument('--environment', choices=URLS, required=True)
    parser.add_argument('--build-number', required=True)
    args = parser.parse_args()
    verify_ipa(args.ipa, args.environment, args.build_number)
    print('App IPA configuration verified; verify its signature separately')


if __name__ == '__main__':
    main()
