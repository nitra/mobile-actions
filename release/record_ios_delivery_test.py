import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('ios_delivery', Path(__file__).with_name('record-ios-delivery.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RecordIosDeliveryTest(unittest.TestCase):
    def setUp(self):
        self.sha = 'a' * 40
        self.digest = 'b' * 64
        self.owner = {'platform': 'ios', 'environment': 'dev', 'sourceSha': self.sha, 'runId': 'run-1'}
        self.upload = {**self.owner, 'artifactSha256': self.digest}
        self.objects = {'ios/109.json': self.owner, 'ios-upload-attempts/109.json': self.upload,
                        'ios-upload-complete/109.json': self.upload}
        self.state = {'app_id': 'app-1', 'build_id': 'build-1', 'available_to_group': True}

    def get(self, name, _token):
        return self.objects.get(name)

    def create(self, name, value, _token):
        self.assertNotIn(name, self.objects)
        self.objects[name] = value

    def record(self, environment='dev'):
        return module.record('109', environment, self.digest, self.sha, 'run-1', 'apple', 'gcs',
                             get=self.get, create=self.create, inspect=lambda *_args: self.state)

    def test_records_only_confirmed_testflight_and_is_idempotent(self):
        self.state['available_to_group'] = False
        with self.assertRaisesRegex(ValueError, 'availability'):
            self.record()
        self.state['available_to_group'] = True
        self.assertFalse(self.record()['already_recorded'])
        self.assertTrue(self.record()['already_recorded'])

    def test_rejects_missing_or_mismatched_upload_receipt(self):
        del self.objects['ios-upload-complete/109.json']
        with self.assertRaisesRegex(ValueError, 'provenance'):
            self.record()

    def test_requires_matching_review_marker_and_exact_submitted_version(self):
        self.owner['environment'] = 'ua'
        self.upload['environment'] = 'ua'
        self.objects['ios-review-attempts/109.json'] = {**self.upload, 'appId': 'app-1',
                                                       'versionId': 'version-1', 'buildId': 'build-1'}
        self.state['app_store_version'] = {'id': 'version-1', 'releaseType': 'AFTER_APPROVAL',
                                           'appVersionState': 'WAITING_FOR_REVIEW'}
        self.assertFalse(self.record('ua')['already_recorded'])
        del self.objects['ios-delivery-complete/109.json']
        self.objects['ios-review-attempts/109.json']['buildId'] = 'other'
        with self.assertRaisesRegex(ValueError, 'submission or provenance'):
            self.record('ua')


if __name__ == '__main__':
    unittest.main()
