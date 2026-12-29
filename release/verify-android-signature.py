#!/usr/bin/env python3
"""Verify every signed AAB entry against a pinned Play upload certificate."""

import argparse
import hashlib
import os
import re
import secrets
import ssl
import subprocess
import tempfile
from pathlib import Path


def verify_signature(bundle, certificate, fingerprint, *, keytool='keytool', jarsigner='jarsigner'):
    """Fail unless the certificate fingerprint and strict JAR verification agree."""
    normalized = fingerprint.replace(':', '').lower()
    if not re.fullmatch(r'[0-9a-f]{64}', normalized):
        raise ValueError('Expected a SHA-256 certificate fingerprint')
    pem = Path(certificate).read_text(encoding='ascii')
    der = ssl.PEM_cert_to_DER_cert(pem)
    if hashlib.sha256(der).hexdigest() != normalized:
        raise ValueError('Upload certificate does not match the pinned fingerprint')

    with tempfile.TemporaryDirectory(prefix='mobile-android-verify-') as directory:
        truststore = str(Path(directory) / 'trust.p12')
        environment = dict(os.environ, MOBILE_VERIFY_TRUSTSTORE_PASSWORD=secrets.token_urlsafe(24), LC_ALL='C')
        for key in ('MOBILE_PLAY_ACCESS_TOKEN', 'MOBILE_GCS_ACCESS_TOKEN', 'MOBILE_RELEASE_ACCESS_TOKEN',
                    'INFISICAL_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL'):
            environment.pop(key, None)
        password = ['-storepass:env', 'MOBILE_VERIFY_TRUSTSTORE_PASSWORD']
        subprocess.run(
            [keytool, '-importcert', '-noprompt', '-alias', 'mobile-upload', '-file', str(certificate),
             '-keystore', truststore, '-storetype', 'PKCS12', *password],
            check=True, capture_output=True, env=environment,
        )
        result = subprocess.run(
            [jarsigner, '-J-Duser.language=en', '-J-Duser.country=US', '-verify', '-strict',
             '-keystore', truststore, *password, str(bundle), 'mobile-upload'],
            check=True, capture_output=True, env=environment,
        )
        # jarsigner can exit zero for a completely unsigned archive, even with -strict.
        if b'jar verified.' not in result.stdout:
            raise ValueError('AAB is not verified as signed')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('aab')
    parser.add_argument('--certificate', required=True)
    parser.add_argument('--sha256', required=True)
    parser.add_argument('--keytool', default='keytool')
    parser.add_argument('--jarsigner', default='jarsigner')
    args = parser.parse_args()
    verify_signature(args.aab, args.certificate, args.sha256, keytool=args.keytool, jarsigner=args.jarsigner)
    print('App AAB signature and pinned upload certificate verified')


if __name__ == '__main__':
    main()
