import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('prepare_ios_version', Path(__file__).with_name('prepare-ios-version.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def listing(data):
    return {'data': data, 'links': {'next': None}}


class PrepareIosVersionTest(unittest.TestCase):
    def setUp(self):
        self.sha = 'a' * 40
        self.digest = 'b' * 64
        self.items = [{'id': 'old', 'attributes': {'platform': 'IOS', 'versionString': '1.0.2',
                                                    'appVersionState': 'READY_FOR_DISTRIBUTION'}}]
        self.events = []
        self.active = []
        self.build = {'id': 'build-1', 'attributes': {'version': '10109', 'processingState': 'VALID', 'expired': False}}

    def fetch(self, url, token):
        self.assertEqual(token, 'apple-token')
        path = url.removeprefix(module.api.API)
        if path.startswith('/v1/apps?'):
            return listing([{'id': 'app-1', 'attributes': {'bundleId': 'com.example.app'}}])
        if path.startswith('/v1/apps/app-1/builds?'):
            return listing([self.build])
        if path.startswith('/v1/apps/app-1/appStoreVersions?'):
            return listing(self.items)
        if path.startswith('/v1/apps/app-1/reviewSubmissions?'):
            return listing(self.active)
        if path.startswith('/v1/appStoreVersions/version-1/build?'):
            return {'data': self.build}
        raise AssertionError(path)

    def claim(self, number, sha, run_id, digest, app, build, token):
        self.assertEqual((number, sha, run_id, digest, app, build, token),
                         ('109', self.sha, 'run-1', self.digest, 'app-1', 'build-1', 'gcs-token'))
        self.events.append('claim')

    def send(self, path, token, body, method):
        self.assertEqual((path, method, token), ('/v1/appStoreVersions', 'POST', 'apple-token'))
        self.events.append('create')
        data = body['data']
        self.assertEqual(data['attributes']['releaseType'], 'AFTER_APPROVAL')
        self.assertEqual(data['relationships']['build']['data']['id'], 'build-1')
        item = {'id': 'version-1', 'attributes': {**data['attributes'], 'appVersionState': 'PREPARE_FOR_SUBMISSION'}}
        self.items.append(item)
        return {'data': item}

    def prepare(self):
        return module.prepare('109', self.digest, self.sha, 'run-1', 'apple-token', 'gcs-token',
                              fetch=self.fetch, send=self.send, claim=self.claim)

    def test_creates_and_rechecks_version_then_reuses_it(self):
        self.items.extend([
            {'id': 'earlier', 'attributes': {'platform': 'IOS', 'versionString': '1.0.77',
                                             'appVersionState': 'READY_FOR_DISTRIBUTION'}},
            {'id': 'first', 'attributes': {'platform': 'IOS', 'versionString': '1.0',
                                           'appVersionState': 'READY_FOR_DISTRIBUTION'}},
        ])
        result = self.prepare()
        self.assertEqual(result['version_id'], 'version-1')
        self.assertFalse(result['already_existed'])
        self.assertFalse(result['metadata_complete_verified'])
        self.assertEqual(self.events, ['claim', 'create'])
        self.assertTrue(self.prepare()['already_existed'])
        self.assertEqual(self.events, ['claim', 'create'])

    def test_rejects_pending_review_or_unprocessed_build(self):
        self.active = [{'id': 'other', 'attributes': {'platform': 'IOS', 'state': 'IN_REVIEW'}}]
        with self.assertRaisesRegex(ValueError, 'active Apple review'):
            self.prepare()
        self.active = []
        self.build['attributes']['processingState'] = 'PROCESSING'
        with self.assertRaisesRegex(ValueError, 'not processed'):
            self.prepare()
        self.assertEqual(self.events, [])

    def test_rejects_version_regression_and_mismatched_existing_release(self):
        self.items.append({'id': 'higher', 'attributes': {'platform': 'IOS', 'versionString': '2.0.0',
                                                         'appVersionState': 'READY_FOR_DISTRIBUTION'}})
        with self.assertRaisesRegex(ValueError, 'not newer'):
            self.prepare()
        self.items.pop()
        self.items.append({'id': 'version-1', 'attributes': {'platform': 'IOS', 'versionString': '1.0.109',
                                                             'appVersionState': 'PREPARE_FOR_SUBMISSION',
                                                             'releaseType': 'MANUAL'}})
        with self.assertRaisesRegex(ValueError, 'release settings'):
            self.prepare()
        self.assertEqual(self.events, [])

    def test_version_marker_requires_matching_uploaded_artifact(self):
        expected = {'platform': 'ios', 'environment': 'ua', 'sourceSha': self.sha, 'runId': 'run-1'}
        objects = {'ios/109.json': expected, 'ios-upload-attempts/109.json': {**expected, 'artifactSha256': self.digest}}
        def get(name, token):
            return objects.get(name)
        def create(name, value, token):
            if name in objects:
                raise ValueError('exists')
            objects[name] = value
        module.claim_version('109', self.sha, 'run-1', self.digest, 'app-1', 'build-1', 'gcs', get=get, create=create)
        self.assertEqual(objects['ios-version-attempts/109.json']['buildId'], 'build-1')
        with self.assertRaisesRegex(ValueError, 'exists'):
            module.claim_version('109', self.sha, 'run-1', self.digest, 'app-1', 'build-1', 'gcs', get=get, create=create)
