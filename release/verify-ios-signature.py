#!/usr/bin/env python3
"""Verify App IPA signature, pinned signing certificate and entitlements on macOS."""

import argparse
import hashlib
import os
import plistlib
import re
import stat
import subprocess
import tempfile
import zipfile
from pathlib import Path, PurePosixPath
import mobile_config

TEAM_ID = mobile_config.TEAM_ID
BUNDLE_ID = mobile_config.APP_ID
MAX_UNPACKED = 2 * 1024 * 1024 * 1024


def verify_signature(ipa, fingerprint, *, run=subprocess.run):
    """Verify an IPA against an independently confirmed SHA-256 leaf certificate."""
    expected = fingerprint.replace(':', '').lower()
    if not re.fullmatch(r'[0-9a-f]{64}', expected):
        raise ValueError('Expected SHA-256 certificate fingerprint')
    with tempfile.TemporaryDirectory(prefix='mobile-ipa-verify-') as temporary:
        root = Path(temporary)
        with zipfile.ZipFile(ipa) as archive:
            entries = archive.infolist()
            names = [entry.filename for entry in entries]
            if len(names) != len(set(names)) or sum(entry.file_size for entry in entries) > MAX_UNPACKED:
                raise ValueError('Invalid or oversized IPA archive')
            for entry in entries:
                path = PurePosixPath(entry.filename)
                mode = entry.external_attr >> 16
                if (path.is_absolute() or '..' in path.parts or '\\' in entry.filename
                        or stat.S_ISLNK(mode) or not path.parts
                        or entry.filename.rstrip('/') != str(path)):
                    raise ValueError('Unsafe IPA archive entry')
            app_names = [name for name in names if re.fullmatch(r'Payload/[^/]+\.app/Info\.plist', name)]
            if len(app_names) != 1:
                raise ValueError('IPA must contain one top-level app')
            app_dir = PurePosixPath(app_names[0]).parent
            archive.extractall(root)
            for entry in entries:
                mode = entry.external_attr >> 16
                if mode & 0o777:
                    os.chmod(root.joinpath(*PurePosixPath(entry.filename).parts), mode & 0o777)
        app = root.joinpath(*app_dir.parts)
        cert_prefix = root / 'signing-cert-'
        try:
            run(['codesign', '--verify', '--deep', '--strict', str(app)], check=True, capture_output=True, timeout=120)
            run(['codesign', '-d', f'--extract-certificates={cert_prefix}', str(app)], check=True, capture_output=True, timeout=30)
            leaf = Path(f'{cert_prefix}0').read_bytes()
            entitlements = run(['codesign', '-d', '--entitlements', '-', '--xml', str(app)], check=True,
                               capture_output=True, timeout=30).stdout
        except (OSError, subprocess.SubprocessError) as error:
            raise ValueError('IPA signature verification failed') from error
        if hashlib.sha256(leaf).hexdigest() != expected:
            raise ValueError('IPA signing certificate fingerprint does not match')
        try:
            values = plistlib.loads(entitlements)
        except (ValueError, TypeError) as error:
            raise ValueError('Invalid signed entitlements') from error
        required = {
            'application-identifier': f'{TEAM_ID}.{BUNDLE_ID}',
            'com.apple.developer.team-identifier': TEAM_ID,
            'aps-environment': 'production',
            'get-task-allow': False,
        }
        if not isinstance(values, dict) or any(values.get(key) != value for key, value in required.items()):
            raise ValueError('IPA signed entitlements do not match App production requirements')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ipa')
    parser.add_argument('--certificate-sha256', required=True)
    args = parser.parse_args()
    verify_signature(args.ipa, args.certificate_sha256)
    print('App IPA signature, certificate fingerprint and entitlements verified')


if __name__ == '__main__':
    main()
