import hashlib
import importlib.util
import os
import shutil
import ssl
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('verify_android_signature', Path(__file__).with_name('verify-android-signature.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


@unittest.skipUnless(shutil.which('keytool') and shutil.which('jarsigner'), 'JDK tools required')
class VerifyAndroidSignatureTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temp.name)
        cls.store = cls.root / 'test.p12'
        cls.cert = cls.root / 'upload.pem'
        cls.unsigned = cls.root / 'unsigned.aab'
        cls.signed = cls.root / 'signed.aab'
        subprocess.run([
            'keytool', '-genkeypair', '-alias', 'test', '-keystore', str(cls.store), '-storetype', 'PKCS12',
            '-storepass', 'test-password', '-keypass', 'test-password', '-keyalg', 'RSA', '-keysize', '2048',
            '-validity', '365', '-dname', 'CN=Example test',
        ], check=True, capture_output=True)
        subprocess.run([
            'keytool', '-exportcert', '-rfc', '-alias', 'test', '-keystore', str(cls.store),
            '-storepass', 'test-password', '-file', str(cls.cert),
        ], check=True, capture_output=True)
        cls.fingerprint = hashlib.sha256(ssl.PEM_cert_to_DER_cert(cls.cert.read_text())).hexdigest()
        cls.other_store = cls.root / 'other.p12'
        cls.other_cert = cls.root / 'other.pem'
        subprocess.run([
            'keytool', '-genkeypair', '-alias', 'other', '-keystore', str(cls.other_store), '-storetype', 'PKCS12',
            '-storepass', 'test-password', '-keypass', 'test-password', '-keyalg', 'RSA', '-keysize', '2048',
            '-validity', '365', '-dname', 'CN=Other test',
        ], check=True, capture_output=True)
        subprocess.run([
            'keytool', '-exportcert', '-rfc', '-alias', 'other', '-keystore', str(cls.other_store),
            '-storepass', 'test-password', '-file', str(cls.other_cert),
        ], check=True, capture_output=True)
        cls.other_fingerprint = hashlib.sha256(ssl.PEM_cert_to_DER_cert(cls.other_cert.read_text())).hexdigest()
        with zipfile.ZipFile(cls.unsigned, 'w') as archive:
            archive.writestr('base/manifest/AndroidManifest.xml', 'synthetic manifest')
        shutil.copyfile(cls.unsigned, cls.signed)
        subprocess.run([
            'jarsigner', '-keystore', str(cls.store), '-storepass', 'test-password', str(cls.signed), 'test',
        ], check=True, capture_output=True)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_accepts_signed_bundle_with_pinned_certificate(self):
        module.verify_signature(self.signed, self.cert, self.fingerprint)

    def test_signing_tools_do_not_inherit_infisical_or_oidc_credentials(self):
        names = ('INFISICAL_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL')

        def run(command, **kwargs):
            for name in names:
                self.assertNotIn(name, kwargs['env'])
            return subprocess.CompletedProcess(command, 0, stdout=b'jar verified.')

        with patch.dict(os.environ, dict.fromkeys(names, 'test')), patch.object(module.subprocess, 'run', side_effect=run):
            module.verify_signature(self.signed, self.cert, self.fingerprint)

    def test_rejects_unsigned_and_wrong_fingerprint(self):
        with self.assertRaises((ValueError, subprocess.CalledProcessError)):
            module.verify_signature(self.unsigned, self.cert, self.fingerprint)
        with self.assertRaises(ValueError):
            module.verify_signature(self.signed, self.cert, '0' * 64)
        with self.assertRaises(subprocess.CalledProcessError):
            module.verify_signature(self.signed, self.other_cert, self.other_fingerprint)

    def test_rejects_added_unsigned_entry(self):
        modified = self.root / 'modified.aab'
        shutil.copyfile(self.signed, modified)
        with zipfile.ZipFile(modified, 'a') as archive:
            archive.writestr('base/assets/unverified.txt', 'modified after signing')
        with self.assertRaises(subprocess.CalledProcessError):
            module.verify_signature(modified, self.cert, self.fingerprint)


if __name__ == '__main__':
    unittest.main()
