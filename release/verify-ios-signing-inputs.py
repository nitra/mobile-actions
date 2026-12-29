#!/usr/bin/env python3
"""Check App signing inputs before using them on a macOS build runner."""

import base64
import hashlib
import os
import plistlib
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
import mobile_config

NAMES = ('IOS_DISTRIBUTION_P12_BASE64', 'IOS_DISTRIBUTION_P12_PASSWORD', 'IOS_PROVISIONING_PROFILE_BASE64')
FINGERPRINT = mobile_config.CERT_SHA256


def load_inputs(environment):
    """Read the iOS signing values supplied to this CI step."""
    values = {name: environment.get(name) for name in NAMES}
    if any(not isinstance(value, str) or not value for value in values.values()):
        raise ValueError('Missing iOS signing inputs')
    return values


def check_inputs(values, *, run=subprocess.run, now=None):
    """Check the P12 key and App profile against the independently pinned certificate."""
    if not isinstance(values, dict) or set(values) != set(NAMES):
        raise ValueError('Missing iOS signing inputs')
    password = values[NAMES[1]]
    if not isinstance(password, str) or not password or len(password) > 1024 or re.search(r'[\r\n\x00]', password):
        raise ValueError('Invalid P12 password')
    try:
        p12, profile = (base64.b64decode(values[name], validate=True) for name in (NAMES[0], NAMES[2]))
    except (TypeError, ValueError) as error:
        raise ValueError('Invalid signing input encoding') from error
    if not p12 or len(p12) > 131072 or not profile or len(profile) > 1024 * 1024:
        raise ValueError('Invalid signing input size')
    env = {key: os.environ[key] for key in ('PATH', 'HOME', 'TMPDIR', 'SYSTEMROOT') if key in os.environ}
    env['MOBILE_P12_CHECK_PASSWORD'] = password

    def openssl(args, data=None):
        try:
            return run(['openssl', *args], input=data, env=env, capture_output=True, check=True, timeout=30).stdout
        except (OSError, subprocess.SubprocessError) as error:
            raise ValueError('Could not validate iOS signing inputs') from error

    with tempfile.TemporaryDirectory(prefix='mobile-ios-inputs-') as directory:
        path = Path(directory) / 'distribution.p12'
        descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(descriptor, 'wb') as file:
            file.write(p12)
        common = ['pkcs12', '-in', str(path), '-passin', 'env:MOBILE_P12_CHECK_PASSWORD']
        cert = openssl([*common, '-clcerts', '-nokeys'])
        der = openssl(['x509', '-outform', 'DER'], cert)
        if hashlib.sha256(der).hexdigest() != FINGERPRINT:
            raise ValueError('P12 certificate does not match pinned App certificate')
        openssl(['x509', '-noout', '-checkend', '0'], cert)
        public = openssl(['x509', '-pubkey', '-noout'], cert)
        public_der = openssl(['pkey', '-pubin', '-outform', 'DER'], public)
        private = openssl([*common, '-nocerts', '-nodes'])
        key_der = openssl(['pkey', '-pubout', '-outform', 'DER'], private)
        if public_der != key_der:
            raise ValueError('P12 private key does not match its certificate')
        decoded = openssl(['cms', '-verify', '-inform', 'DER', '-noverify'], profile)
    try:
        data = plistlib.loads(decoded)
        entitlements = data['Entitlements']
        expiry = data['ExpirationDate'].replace(tzinfo=timezone.utc)
        certificates = data['DeveloperCertificates']
        uuid = data['UUID']
    except (KeyError, TypeError, ValueError, AttributeError) as error:
        raise ValueError('Invalid provisioning profile') from error
    current = now or datetime.now(timezone.utc)
    if (not isinstance(uuid, str) or not re.fullmatch(r'[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}', uuid)
            or expiry <= current or not isinstance(certificates, list) or der not in certificates
            or not isinstance(entitlements, dict)
            or entitlements.get('application-identifier') != f'{mobile_config.TEAM_ID}.{mobile_config.APP_ID}'
            or entitlements.get('aps-environment') != 'production'
            or entitlements.get('get-task-allow') is not False):
        raise ValueError('Provisioning profile does not match App signing requirements')
    return uuid


def main():
    check_inputs(load_inputs(os.environ))
    print('App iOS signing inputs match the pinned certificate and profile requirements')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError) as error:
        print(f'App iOS signing input check failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
