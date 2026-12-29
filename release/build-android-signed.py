#!/usr/bin/env python3
"""Build App Android with signing values supplied by the CI secret provider."""

import base64
import os
import subprocess
import sys
import tempfile
from pathlib import Path
import mobile_config

SIGNING_ENV = {
    'keystore_base64': 'ANDROID_KEYSTORE_BASE64',
    'store_password': 'ANDROID_STORE_PASSWORD',
    'key_alias': 'ANDROID_KEY_ALIAS',
    'key_password': 'ANDROID_KEY_PASSWORD',
}


def load_secret(environment):
    """Read the four signing values supplied to this CI step."""
    values = {field: environment.get(name) for field, name in SIGNING_ENV.items()}
    if any(not isinstance(value, str) or not value for value in values.values()):
        raise ValueError('Missing Android signing secret')
    return values


def signed_build(secret, temp_root, *, runner=subprocess.run):
    """Use an owner-only temporary keystore and remove it after the build."""
    if not isinstance(secret, dict) or set(secret) != {'keystore_base64', 'store_password', 'key_alias', 'key_password'}:
        raise ValueError('Invalid Android signing secret fields')
    for name in ('store_password', 'key_alias', 'key_password'):
        value = secret[name]
        if not isinstance(value, str) or not value or len(value) > 1024 or any(c in value for c in '\r\n\x00'):
            raise ValueError(f'Invalid Android signing field: {name}')
    try:
        keystore = base64.b64decode(secret['keystore_base64'], validate=True)
    except (TypeError, ValueError) as error:
        raise ValueError('Invalid Android keystore encoding') from error
    if not keystore or len(keystore) > 65536:
        raise ValueError('Invalid Android keystore size')

    with tempfile.TemporaryDirectory(prefix='mobile-signing-', dir=temp_root) as directory:
        store = Path(directory) / 'upload.keystore'
        descriptor = os.open(store, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(descriptor, 'wb') as file:
            file.write(keystore)
        environment = dict(os.environ)
        for name in (*SIGNING_ENV.values(), 'MOBILE_RELEASE_ACCESS_TOKEN', 'INFISICAL_TOKEN',
                     'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL'):
            environment.pop(name, None)
        environment.update({
            'MOBILE_ANDROID_STORE_FILE': str(store),
            'MOBILE_ANDROID_STORE_PASSWORD': secret['store_password'],
            'MOBILE_ANDROID_KEY_ALIAS': secret['key_alias'],
            'MOBILE_ANDROID_KEY_PASSWORD': secret['key_password'],
            'MOBILE_REQUIRE_ANDROID_SIGNING': 'true',
        })
        runner(['./gradlew', '--no-daemon', 'bundleRelease'], cwd=f'{mobile_config.APP_DIR}/android', env=environment, check=True)


def main():
    temp_root = os.environ.get('RUNNER_TEMP')
    if not temp_root or not Path(temp_root).is_dir():
        raise ValueError('RUNNER_TEMP must be an existing directory')
    signed_build(load_secret(os.environ), temp_root)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f'App Android signed build failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
