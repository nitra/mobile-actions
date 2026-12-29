import hashlib
import importlib.util
import plistlib
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

spec = importlib.util.spec_from_file_location('verify_ios_signature', Path(__file__).with_name('verify-ios-signature.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class VerifyIosSignatureTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.ipa = Path(self.temp.name) / 'app.ipa'
        with zipfile.ZipFile(self.ipa, 'w') as archive:
            archive.writestr('Payload/App.app/Info.plist', plistlib.dumps({'CFBundleIdentifier': 'com.example.app'}))
        self.cert = b'disposable test certificate'
        self.fingerprint = hashlib.sha256(self.cert).hexdigest()
        self.entitlements = {'application-identifier': 'TEAM123456.com.example.app',
                             'com.apple.developer.team-identifier': 'TEAM123456',
                             'aps-environment': 'production', 'get-task-allow': False}
        self.calls = []

    def fake_codesign(self, args, **_kwargs):
        self.calls.append(args)
        extraction = next((arg for arg in args if arg.startswith('--extract-certificates=')), None)
        if extraction:
            prefix = extraction.split('=', 1)[1]
            Path(prefix + '0').write_bytes(self.cert)
        data = plistlib.dumps(self.entitlements) if '--entitlements' in args else b''
        return subprocess.CompletedProcess(args, 0, stdout=data, stderr=b'')

    def test_requires_matching_certificate_and_production_entitlements(self):
        module.verify_signature(self.ipa, self.fingerprint, run=self.fake_codesign)
        self.assertIn('--verify', self.calls[0])
        with self.assertRaisesRegex(ValueError, 'fingerprint'):
            module.verify_signature(self.ipa, '0' * 64, run=self.fake_codesign)
        self.entitlements['get-task-allow'] = True
        with self.assertRaisesRegex(ValueError, 'entitlements'):
            module.verify_signature(self.ipa, self.fingerprint, run=self.fake_codesign)

    @unittest.skipUnless(sys.platform == 'darwin', 'macOS codesign required')
    def test_actual_codesign_rejects_unsigned_ipa(self):
        with self.assertRaisesRegex(ValueError, 'signature verification'):
            module.verify_signature(self.ipa, self.fingerprint)

    def test_rejects_bad_signatures_and_unsafe_archives(self):
        def fail(*args, **kwargs):
            raise subprocess.CalledProcessError(1, args[0])
        with self.assertRaisesRegex(ValueError, 'signature verification'):
            module.verify_signature(self.ipa, self.fingerprint, run=fail)
        with zipfile.ZipFile(self.ipa, 'a') as archive:
            link = zipfile.ZipInfo('Payload/App.app/link')
            link.create_system = 3
            link.external_attr = (stat.S_IFLNK | 0o777) << 16
            archive.writestr(link, '../../outside')
        with self.assertRaisesRegex(ValueError, 'Unsafe'):
            module.verify_signature(self.ipa, self.fingerprint, run=self.fake_codesign)
