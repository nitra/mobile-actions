import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('submit_ios_review', Path(__file__).with_name('submit-ios-review.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def listing(data):
    return {'data': data, 'links': {'next': None}}


class SubmitIosReviewTest(unittest.TestCase):
    def setUp(self):
        self.sha = 'a' * 40
        self.digest = 'b' * 64
        self.active = []
        self.items = []
        self.notes = module.NOTES
        self.calls = []
        self.objects = {}
        self.version = {'id': 'version-1', 'attributes': {'platform': 'IOS', 'versionString': '1.0.109',
                                                          'releaseType': 'AFTER_APPROVAL',
                                                          'appVersionState': 'PREPARE_FOR_SUBMISSION'}}

    def fetch(self, url, token):
        self.assertEqual(token, 'apple-token')
        path = url.removeprefix(module.api.API)
        if path.startswith('/v1/apps?'):
            return listing([{'id': 'app-1', 'attributes': {'bundleId': 'com.example.app'}}])
        if path.startswith('/v1/apps/app-1/appStoreVersions?'):
            return listing([self.version])
        if path.startswith('/v1/appStoreVersions/version-1/build?'):
            return {'data': {'id': 'build-1', 'attributes': {'version': '10109', 'processingState': 'VALID', 'expired': False}}}
        if path.startswith('/v1/appStoreVersions/version-1/appStoreVersionLocalizations?'):
            return listing([{'id': 'loc-uk', 'attributes': {'locale': 'uk', 'whatsNew': self.notes}}])
        if path.startswith('/v1/apps/app-1/reviewSubmissions?'):
            return listing(self.active)
        if path.startswith('/v1/reviewSubmissions/sub-1/items?'):
            return listing(self.items)
        if path == '/v1/reviewSubmissions/sub-1':
            return {'data': self.active[0]}
        raise AssertionError(f'Unexpected URL: {path}')

    def send(self, path, token, body, method):
        self.calls.append((path, method, body))
        if path == '/v1/reviewSubmissions':
            self.active = [{'id': 'sub-1', 'attributes': {'platform': 'IOS', 'state': 'READY_FOR_REVIEW'}}]
            return {'data': self.active[0]}
        if path == '/v1/reviewSubmissionItems':
            self.items = [{'id': 'item-1', 'relationships': {'appStoreVersion': {
                'data': {'type': 'appStoreVersions', 'id': 'version-1'}}}}]
            return {'data': self.items[0]}
        if path == '/v1/reviewSubmissions/sub-1':
            self.active[0]['attributes']['state'] = 'WAITING_FOR_REVIEW'
            return {'data': self.active[0]}
        raise AssertionError(path)

    def claim(self, number, sha, run_id, digest, app, version, build, token):
        self.assertEqual((number, sha, run_id, digest, app, version, build, token),
                         ('109', self.sha, 'run-1', self.digest, 'app-1', 'version-1', 'build-1', 'gcs-token'))
        self.calls.append(('claim',))
        self.objects[f'ios-review-attempts/{number}.json'] = {
            'platform': 'ios', 'environment': 'ua', 'sourceSha': sha, 'runId': run_id,
            'artifactSha256': digest, 'appId': app, 'versionId': version, 'buildId': build}

    def submit(self, **overrides):
        options = {'fetch': self.fetch, 'send': self.send, 'claim': self.claim,
                   'get': lambda path, _token: self.objects.get(path),
                   'record': lambda path, data, _token: self.objects.update({path: data})}
        options.update(overrides)
        return module.submit('109', self.digest, self.sha, 'run-1', 'apple-token', 'gcs-token', **options)

    def test_creates_single_item_submission_and_verifies_review_state(self):
        result = self.submit()
        self.assertEqual(result, {'submission_id': 'sub-1', 'already_submitted': False, 'published': False})
        self.assertEqual([x[0] for x in self.calls], ['claim', '/v1/reviewSubmissions', '/v1/reviewSubmissionItems',
                                                    '/v1/reviewSubmissions/sub-1'])
        self.assertTrue(self.calls[-1][2]['data']['attributes']['submitted'])
        before = len(self.calls)
        self.assertTrue(self.submit()['already_submitted'])
        self.assertEqual(len(self.calls), before)

    def test_rejects_other_active_submissions_without_changes(self):
        self.active = [{'id': 'sub-1', 'attributes': {'platform': 'IOS', 'state': 'READY_FOR_REVIEW'}}]
        with self.assertRaisesRegex(ValueError, 'Existing active'):
            self.submit()
        self.assertEqual(self.calls, [])

    def test_resumes_only_the_exact_recorded_draft(self):
        def blocked(path, token, body, method):
            if path == '/v1/reviewSubmissionItems':
                raise ValueError('metadata required')
            return self.send(path, token, body, method)

        with self.assertRaisesRegex(ValueError, 'metadata required'):
            self.submit(send=blocked)
        self.calls.clear()
        marker = self.objects['ios-review-submissions/109.json']
        marker['submissionId'] = 'another-draft'
        with self.assertRaisesRegex(ValueError, 'Existing active'):
            self.submit()
        self.assertEqual(self.calls, [])
        marker['submissionId'] = 'sub-1'
        self.assertFalse(self.submit()['already_submitted'])
        self.assertEqual([x[0] for x in self.calls], ['/v1/reviewSubmissionItems', '/v1/reviewSubmissions/sub-1'])

    def test_rejects_other_items_before_submitting(self):
        def send(path, token, body, method):
            result = self.send(path, token, body, method)
            if path == '/v1/reviewSubmissionItems':
                self.items.append({'id': 'unrelated-item'})
            return result
        with self.assertRaisesRegex(ValueError, 'contents changed'):
            self.submit(send=send)
        self.assertNotIn('/v1/reviewSubmissions/sub-1', [x[0] for x in self.calls])

    def test_rejects_item_with_another_populated_relationship(self):
        def send(path, token, body, method):
            result = self.send(path, token, body, method)
            if path == '/v1/reviewSubmissionItems':
                self.items[0]['relationships']['appEvent'] = {'data': {'type': 'appEvents', 'id': 'event-1'}}
            return result
        with self.assertRaisesRegex(ValueError, 'contents changed'):
            self.submit(send=send)
        self.assertNotIn('/v1/reviewSubmissions/sub-1', [x[0] for x in self.calls])

    def test_rejects_unapproved_release_notes_before_mutation(self):
        self.notes = 'old text'
        with self.assertRaisesRegex(ValueError, 'release notes'):
            self.submit()
        self.assertEqual(self.calls, [])

    def test_rejects_wrong_release_type_before_mutation(self):
        self.version['attributes']['releaseType'] = 'MANUAL'
        with self.assertRaisesRegex(ValueError, 'release settings'):
            self.submit()
        self.assertEqual(self.calls, [])

    def test_claim_requires_matching_upload_and_atomic_marker(self):
        expected = {'platform': 'ios', 'environment': 'ua', 'sourceSha': self.sha, 'runId': 'run-1'}
        objects = {'ios/109.json': expected, 'ios-upload-attempts/109.json': {**expected, 'artifactSha256': self.digest}}
        def get(name, token):
            return objects.get(name)
        def create(name, value, token):
            if name in objects:
                raise ValueError('exists')
            objects[name] = value
        module.claim_review('109', self.sha, 'run-1', self.digest, 'app-1', 'version-1', 'build-1', 'gcs',
                            get=get, create=create)
        self.assertEqual(objects['ios-review-attempts/109.json']['buildId'], 'build-1')
        with self.assertRaisesRegex(ValueError, 'exists'):
            module.claim_review('109', self.sha, 'run-1', self.digest, 'app-1', 'version-1', 'build-1', 'gcs',
                                get=get, create=create)
