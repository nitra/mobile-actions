import base64
import hashlib
import importlib.util
import plistlib
import subprocess
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('ios_inputs', Path(__file__).with_name('verify-ios-signing-inputs.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class VerifyIosSigningInputsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temp.name)
        key, cert, p12 = (cls.root / name for name in ('key.pem', 'cert.pem', 'identity.p12'))
        def openssl(*args):
            return subprocess.run(['openssl', *map(str, args)], check=True, capture_output=True).stdout
        openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Fixture',
                '-keyout', key, '-out', cert)
        openssl('pkcs12', '-export', '-inkey', key, '-in', cert, '-out', p12, '-passout', 'pass:fixture')
        der = openssl('x509', '-in', cert, '-outform', 'DER')
        cls.old_fingerprint = module.FINGERPRINT
        module.FINGERPRINT = hashlib.sha256(der).hexdigest()
        profile = {'UUID': '12345678-1234-1234-1234-123456789abc', 'DeveloperCertificates': [der],
                   'ExpirationDate': datetime(2099, 1, 1), 'Entitlements': {
            'application-identifier': 'TEAM123456.com.example.app', 'aps-environment': 'production',
            'get-task-allow': False,
        }}
        plist = cls.root / 'profile.plist'
        cms = cls.root / 'profile.mobileprovision'
        plist.write_bytes(plistlib.dumps(profile))
        openssl('cms', '-sign', '-binary', '-in', plist, '-signer', cert, '-inkey', key, '-outform', 'DER',
                '-nodetach', '-out', cms)
        cls.values = {module.NAMES[0]: base64.b64encode(p12.read_bytes()).decode(),
                      module.NAMES[1]: 'fixture', module.NAMES[2]: base64.b64encode(cms.read_bytes()).decode()}

    @classmethod
    def tearDownClass(cls):
        module.FINGERPRINT = cls.old_fingerprint
        cls.temp.cleanup()

    def test_reads_only_named_signing_values(self):
        self.assertEqual(module.load_inputs({**self.values, 'UNRELATED_SECRET': 'not-read'}), self.values)
        with self.assertRaisesRegex(ValueError, 'Missing iOS signing inputs'):
            module.load_inputs({module.NAMES[0]: self.values[module.NAMES[0]]})

    def test_valid_key_certificate_and_profile(self):
        self.assertEqual(module.check_inputs(self.values), '12345678-1234-1234-1234-123456789abc')

    def test_signing_tools_do_not_inherit_ci_tokens(self):
        environments = []
        def run(*args, **kwargs):
            environments.append(kwargs['env'])
            return subprocess.run(*args, **kwargs)
        with patch.dict('os.environ', {'INFISICAL_TOKEN': 'secret', 'MOBILE_GCS_ACCESS_TOKEN': 'secret'}):
            module.check_inputs(self.values, run=run)
        self.assertTrue(environments)
        self.assertTrue(all('INFISICAL_TOKEN' not in env and 'MOBILE_GCS_ACCESS_TOKEN' not in env
                            for env in environments))

    def test_wrong_password_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'Could not validate'):
            module.check_inputs({**self.values, module.NAMES[1]: 'incorrect'})

    def test_wrong_certificate_is_rejected(self):
        old = module.FINGERPRINT
        try:
            module.FINGERPRINT = '0' * 64
            with self.assertRaisesRegex(ValueError, 'does not match pinned'):
                module.check_inputs(self.values)
        finally:
            module.FINGERPRINT = old

    def test_invalid_profile_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'Could not validate'):
            module.check_inputs({**self.values, module.NAMES[2]: base64.b64encode(b'invalid').decode()})


if __name__ == '__main__':
    unittest.main()
