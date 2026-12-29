import importlib.util
import io
import json
import os
import tempfile
import urllib.error
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('commit_play_edit', Path(__file__).with_name('commit-play-edit.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class CommitPlayEditTest(unittest.TestCase):
    def setUp(self):
        self.sha = 'a' * 40
        self.digest = 'b' * 64
        self.events = []
        self.objects = {
            'android/109.json': {'platform': 'android', 'environment': 'ua', 'sourceSha': self.sha, 'runId': 'run-1'},
            'android-upload-attempts/109.json': {'platform': 'android', 'environment': 'ua', 'sourceSha': self.sha,
                                                 'runId': 'run-1', 'artifactSha256': self.digest},
        }

    def get_object(self, name, _token):
        return self.objects.get(name)

    def create_object(self, name, value, _token):
        if name in self.objects:
            raise ValueError('Already exists')
        self.objects[name] = value
        self.events.append(('create', name))

    def claim(self, number, environment, sha, run_id, digest, edit_id, codes, token):
        return module.claim_commit(number, environment, sha, run_id, digest, edit_id, codes, token,
                                   get=self.get_object, create=self.create_object)

    def fetch(self, url, token):
        self.assertEqual(token, 'play-token')
        if url.endswith('/bundles'):
            return {'bundles': [{'versionCode': 109, 'sha256': self.digest}]}
        if url.endswith('/tracks/production'):
            return {'track': 'production', 'releases': [{'name': '1.0.109', 'status': 'completed',
                                                        'versionCodes': ['100', '109']}]}
        return {'id': 'edit-1'}

    def request(self, url, token, *, data, method):
        self.assertEqual((token, data, method), ('play-token', b'', 'POST'))
        self.events.append(('request', url))
        return {'id': 'edit-1'}

    def commit(self, **overrides):
        opts = {'fetch': self.fetch, 'request': self.request, 'claim': self.claim, 'create': self.create_object}
        opts.update(overrides)
        return module.commit('edit-1', 'ua', '109', self.digest, ['100', '109'], 'play-token', self.sha,
                             'run-1', 'gcs-token', **opts)

    def test_commits_only_after_validation_and_atomic_claim(self):
        result = self.commit()
        self.assertTrue(result['committed'])
        self.assertFalse(result['review_or_publication_verified'])
        self.assertTrue(self.events[0][1].endswith(':validate'))
        self.assertEqual(self.events[1][0], 'create')
        self.assertTrue(self.events[2][1].endswith(':commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW'))
        self.assertEqual(self.objects['android-commit-attempts/109/1-committed.json'], {'editId': 'edit-1'})
        with self.assertRaisesRegex(ValueError, 'unresolved'):
            self.commit()

    def test_known_review_conflict_records_safe_retry_and_allows_next_attempt(self):
        def request(url, token, *, data, method):
            if url.endswith(':validate'):
                return {'id': 'edit-1'}
            payload = {'error': {'details': [{'reason': 'CHANGES_ALREADY_IN_REVIEW'}]}}
            raise urllib.error.HTTPError(url, 400, 'conflict', {}, io.BytesIO(json.dumps(payload).encode()))
        result = self.commit(request=request)
        self.assertTrue(result['retryable_after_review'])
        result = self.commit()
        self.assertTrue(result['committed'])
        self.assertIn('android-commit-attempts/109/2.json', self.objects)

    def test_denied_validation_reports_message_before_claiming_commit(self):
        def request(url, token, *, data, method):
            self.assertTrue(url.endswith(':validate'))
            payload = {'error': {'message': f'Production validation requires approval. {token}'}}
            raise urllib.error.HTTPError(url, 403, 'Forbidden', {}, io.BytesIO(json.dumps(payload).encode()))

        with self.assertRaisesRegex(ValueError, 'HTTP 403.*Production validation requires approval') as error:
            self.commit(request=request)
        self.assertNotIn('play-token', str(error.exception))
        self.assertFalse(any(name.startswith('android-commit-attempts/') for name in self.objects))

    def test_cli_writes_private_receipt_only_after_known_review_conflict(self):
        result = {'edit_id': 'edit-1', 'committed': False, 'retryable_after_review': True,
                  'retry_marker': 'android-commit-attempts/109/1'}
        argv = ['commit-play-edit.py', '--edit-id', 'edit-1', '--environment', 'ua', '--build-number', '109',
                '--bundle-sha256', self.digest, '--version-codes', '100,109']
        with tempfile.TemporaryDirectory() as root:
            receipt = Path(root) / 'receipt.json'
            with patch.object(module, 'commit', return_value=result), patch.object(module.sys, 'argv', argv), \
                    patch.dict(os.environ, {'MOBILE_PLAY_WAIT_RECEIPT': str(receipt)}), patch('builtins.print'):
                with self.assertRaises(SystemExit) as error:
                    module.main()
            self.assertEqual(error.exception.code, 75)
            self.assertEqual(receipt.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(receipt.read_text())['marker'], result['retry_marker'])

    def test_timeout_blocks_unsafe_retries(self):
        def request(url, token, *, data, method):
            if url.endswith(':validate'):
                return {'id': 'edit-1'}
            raise TimeoutError()
        with self.assertRaisesRegex(ValueError, 'uncertain'):
            self.commit(request=request)
        with self.assertRaisesRegex(ValueError, 'unresolved'):
            self.commit()

    def test_failed_success_marker_blocks_a_repeat_commit(self):
        def create(name, value, token):
            if name.endswith('-committed.json'):
                raise ValueError('receipt write failed')
            return self.create_object(name, value, token)
        with self.assertRaisesRegex(ValueError, 'receipt write failed'):
            self.commit(create=create)
        with self.assertRaisesRegex(ValueError, 'unresolved'):
            self.commit()

    def test_rejects_mismatched_track_before_commit(self):
        with self.assertRaisesRegex(ValueError, 'track'):
            module.commit('edit-1', 'ua', '109', self.digest, ['109'], 'play-token', self.sha, 'run-1', 'gcs-token',
                          fetch=self.fetch, request=self.request, claim=self.claim, create=self.create_object)
        self.assertEqual(self.events, [])

    def test_known_not_committed_attempt_cannot_resume_in_new_edit(self):
        expected = {'platform': 'android', 'environment': 'ua', 'sourceSha': self.sha, 'runId': 'run-1',
                    'artifactSha256': self.digest, 'editId': 'previous-edit', 'versionCodes': [100, 109]}
        self.objects['android-commit-attempts/109/1.json'] = expected
        self.objects['android-commit-attempts/109/1-not-committed.json'] = {'reason': 'CHANGES_ALREADY_IN_REVIEW'}
        with self.assertRaisesRegex(ValueError, 'unexpected identity'):
            self.commit()

    def test_previous_attempt_identity_must_match(self):
        self.objects['android-commit-attempts/109/1.json'] = {'editId': 'other'}
        self.objects['android-commit-attempts/109/1-not-committed.json'] = {'reason': 'CHANGES_ALREADY_IN_REVIEW'}
        with self.assertRaisesRegex(ValueError, 'unexpected identity'):
            self.commit()
