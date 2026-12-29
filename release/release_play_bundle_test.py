import importlib.util
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('release_play_bundle', Path(__file__).with_name('release-play-bundle.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ReleasePlayBundleTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.aab = self.root / 'app.aab'
        self.jar = self.root / 'bundletool.jar'
        self.cert = self.root / 'upload.pem'
        for path in (self.aab, self.jar, self.cert):
            path.write_bytes(b'fake')
        self.sha = 'a' * 40
        self.digest = 'b' * 64
        self.fingerprint = 'c' * 64
        self.events = []
        self.observed = [100, 108]
        self.commit_result = {'edit_id': 'edit-1', 'committed': True, 'review_or_publication_verified': False}

    def metadata(self, aab, environment, number, tool):
        self.events.append('metadata')
        self.assertEqual((aab, environment, number, tool), (self.aab, 'ua', '109', self.jar))

    def signature(self, aab, cert, fingerprint):
        self.events.append('signature')
        self.assertEqual((aab, cert, fingerprint), (self.aab, self.cert, self.fingerprint))

    def create(self, token):
        self.events.append('create')
        self.assertEqual(token, 'play-token')
        return 'edit-1'

    def inspect(self, edit_id, token):
        self.events.append('inspect')
        return {'edit_id': edit_id, 'current_version_codes': self.observed}

    def upload(self, *args):
        self.events.append('upload')
        self.assertEqual((args[1], args[6]), ('109', 'edit-1'))
        return {'sha256': self.digest}

    def assign(self, edit_id, environment, number, digest, token):
        self.events.append('assign')
        self.assertEqual((edit_id, environment, number, digest), ('edit-1', 'ua', '109', self.digest))
        return {'track': 'production', 'version_codes': [100, 109]}

    def record(self, name, value, token):
        self.events.append('record')
        self.assertEqual((name, token), ('android-upload-complete/109.json', 'gcs-token'))
        self.assertEqual(value, {'platform': 'android', 'environment': 'ua', 'sourceSha': self.sha, 'runId': 'run-1',
                                 'artifactSha256': self.digest, 'editId': 'edit-1'})

    def commit(self, edit_id, environment, number, digest, codes, token, sha, run_id, gcs):
        self.events.append('commit')
        self.assertEqual((edit_id, environment, number, digest, codes, sha, run_id),
                         ('edit-1', 'ua', '109', self.digest, ['100', '109'], self.sha, 'run-1'))
        return self.commit_result

    def release(self, generation='123'):
        return module.release(self.aab, '109', 'ua', self.jar, self.cert, self.fingerprint, 'play-token',
                              self.sha, 'run-1', 'gcs-token', self.root, generation, verify_metadata=self.metadata,
                              verify_signature=self.signature, create=self.create, inspect=self.inspect,
                              upload=self.upload, record=self.record, assign=self.assign, commit=self.commit)

    def test_runs_verified_steps_in_order_without_claiming_publication(self):
        result = self.release()
        self.assertEqual(self.events, ['metadata', 'signature', 'create', 'inspect', 'upload', 'record',
                                       'assign', 'commit'])
        self.assertTrue(result['commit']['committed'])
        self.assertFalse(result['commit']['review_or_publication_verified'])
        self.assertEqual(result['track'], 'production')

    def test_missing_lock_or_old_version_stops_before_upload(self):
        with self.assertRaisesRegex(ValueError, 'missing lock'):
            self.release(generation='')
        self.assertEqual(self.events, [])
        self.observed = [100, 109]
        with self.assertRaisesRegex(ValueError, 'not newer'):
            self.release()
        self.assertEqual(self.events, ['metadata', 'signature', 'create', 'inspect'])

    def test_known_review_conflict_propagates_for_safe_lock_release(self):
        self.commit_result = {'edit_id': 'edit-1', 'committed': False, 'retryable_after_review': True,
                              'retry_marker': 'android-commit-attempts/109/1'}
        result = self.release()
        self.assertTrue(result['commit']['retryable_after_review'])
        self.assertEqual(result['sha256'], self.digest)
