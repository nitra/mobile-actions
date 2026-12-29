import hashlib
import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('upload_ios_ipa', Path(__file__).with_name('upload-ios-ipa.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class UploadIosIpaTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.ipa = Path(self.temp.name) / 'source.ipa'
        self.ipa.write_bytes(b'fake ipa')
        self.sha = 'a' * 40
        self.credentials = {'issuer_id': '57246542-96fe-1a63-e053-0824d011072a', 'key_id': '2X9R4HXF34',
                            'private_key_p8': '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n'}
        self.events = []

    def upload(self, **overrides):
        options = dict(verify_metadata=self.verify_metadata, verify_signature=self.verify_signature,
                       claim=self.claim, complete=self.complete, run=self.run_altool)
        options.update(overrides)
        return module.upload(self.ipa, '109', 'dev', 'fingerprint', self.sha, 'run-1', 'gcs-token',
                             self.credentials, self.temp.name, **options)

    def verify_metadata(self, path, environment, number):
        self.assertEqual((path.read_bytes(), environment, number), (b'fake ipa', 'dev', '109'))
        self.events.append('metadata')

    def verify_signature(self, path, fingerprint):
        self.assertEqual((path.read_bytes(), fingerprint), (b'fake ipa', 'fingerprint'))
        self.events.append('signature')

    def claim(self, number, environment, sha, run_id, artifact_sha, token):
        self.assertEqual((number, environment, sha, run_id, token), ('109', 'dev', self.sha, 'run-1', 'gcs-token'))
        self.assertEqual(artifact_sha, hashlib.sha256(b'fake ipa').hexdigest())
        self.events.append('claim')

    def complete(self, number, environment, sha, run_id, artifact_sha, token):
        self.assertEqual((number, environment, sha, run_id, token), ('109', 'dev', self.sha, 'run-1', 'gcs-token'))
        self.assertEqual(artifact_sha, hashlib.sha256(b'fake ipa').hexdigest())
        self.events.append('complete')

    def run_altool(self, args, *, cwd, env, **_kwargs):
        action = 'validate' if '--validate-app' in args else 'upload'
        self.events.append(action)
        key = cwd / 'private_keys' / 'AuthKey_2X9R4HXF34.p8'
        self.assertEqual(key.read_text(), self.credentials['private_key_p8'])
        self.assertEqual(key.stat().st_mode & 0o777, 0o600)
        self.assertNotIn('MOBILE_GCS_ACCESS_TOKEN', env)
        self.assertNotIn('MOBILE_ASC_TOKEN', env)
        self.assertEqual(env['API_PRIVATE_KEYS_DIR'], str(cwd / 'private_keys'))
        self.assertEqual(args[:3], ['xcrun', 'altool', '--validate-app' if action == 'validate' else '--upload-app'])
        self.assertNotIn(self.credentials['private_key_p8'], args)
        return subprocess.CompletedProcess(args, 0)

    def test_verifies_before_claim_and_removes_private_key(self):
        digest = self.upload()
        self.assertEqual(digest, hashlib.sha256(b'fake ipa').hexdigest())
        self.assertEqual(self.events, ['metadata', 'signature', 'validate', 'claim', 'upload', 'complete'])
        self.assertEqual(list(Path(self.temp.name).glob('mobile-ios-upload-*')), [])

    def test_failed_verification_never_claims_or_uploads(self):
        def fail(*_args):
            raise ValueError('bad signature')
        with self.assertRaisesRegex(ValueError, 'bad signature'):
            self.upload(verify_signature=fail)
        self.assertEqual(self.events, ['metadata'])

    def test_failed_altool_is_uncertain_and_cleans_key(self):
        def fail_upload(*args, **kwargs):
            if '--validate-app' in args[0]:
                return self.run_altool(*args, **kwargs)
            raise subprocess.TimeoutExpired(args[0], 1)
        with self.assertRaisesRegex(ValueError, 'uncertain'):
            self.upload(run=fail_upload)
        self.assertEqual(self.events, ['metadata', 'signature', 'validate', 'claim'])
        self.assertEqual(list(Path(self.temp.name).glob('mobile-ios-upload-*')), [])

    def test_failed_apple_validation_does_not_consume_upload_attempt(self):
        def fail(*args, **kwargs):
            raise subprocess.CalledProcessError(1, args[0])
        with self.assertRaisesRegex(ValueError, 'validation'):
            self.upload(run=fail)
        self.assertEqual(self.events, ['metadata', 'signature'])
        self.assertEqual(list(Path(self.temp.name).glob('mobile-ios-upload-*')), [])

    def test_claim_requires_matching_reservation_and_atomic_marker(self):
        expected = {'platform': 'ios', 'environment': 'dev', 'sourceSha': self.sha, 'runId': 'run-1'}
        requests = []
        def request(url, token, *, data=None):
            requests.append((url, token, data))
            return expected if data is None else {'name': 'ios-upload-attempts/109.json', 'generation': '1'}
        module.claim_upload('109', 'dev', self.sha, 'run-1', 'b' * 64, 'token', request=request)
        self.assertIn('ifGenerationMatch=0', requests[1][0])
        self.assertEqual(json.loads(requests[1][2])['artifactSha256'], 'b' * 64)
        with self.assertRaisesRegex(ValueError, 'reservation'):
            module.claim_upload('109', 'ua', self.sha, 'run-1', 'b' * 64, 'token', request=request)

    def test_completion_receipt_is_atomic_and_contains_exact_upload_identity(self):
        requests = []
        def request(url, token, *, data=None):
            requests.append((url, token, json.loads(data)))
            return {'name': 'ios-upload-complete/109.json', 'generation': '2'}
        module.record_upload('109', 'dev', self.sha, 'run-1', 'b' * 64, 'token', request=request)
        self.assertIn('ifGenerationMatch=0', requests[0][0])
        self.assertEqual(requests[0][2], {'platform': 'ios', 'environment': 'dev', 'sourceSha': self.sha,
                                          'runId': 'run-1', 'artifactSha256': 'b' * 64})

    def test_failed_completion_receipt_does_not_repeat_upload(self):
        def fail(*_args):
            raise ValueError('receipt uncertain')
        with self.assertRaisesRegex(ValueError, 'receipt uncertain'):
            self.upload(complete=fail)
        self.assertEqual(self.events, ['metadata', 'signature', 'validate', 'claim', 'upload'])
