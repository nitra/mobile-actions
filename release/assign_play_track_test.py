import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('assign_play_track', Path(__file__).with_name('assign-play-track.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class AssignPlayTrackTest(unittest.TestCase):
    def setUp(self):
        self.sha = 'a' * 64
        self.track = {'track': 'production', 'releases': [{'status': 'completed', 'versionCodes': ['100']},
                                                           {'status': 'draft', 'name': '1.0.106', 'versionCodes': ['108']}]}
        self.writes = []

    def fetch(self, url, token):
        self.assertEqual(token, 'token')
        if url.endswith('/bundles'):
            return {'bundles': [{'versionCode': 109, 'sha256': self.sha}]}
        if url.endswith('/tracks/production'):
            return self.track
        return {'id': 'edit-1'}

    def put(self, url, token, body):
        self.writes.append(body)
        self.track = body
        return body

    def assign(self, **kwargs):
        return module.assign('edit-1', 'ua', '109', self.sha, 'token', fetch=self.fetch, put=kwargs.get('put', self.put))

    def test_replaces_published_code_and_only_approved_draft(self):
        result = self.assign()
        self.assertFalse(result['committed'])
        self.assertEqual(result['version_codes'], [109])
        self.assertEqual(self.writes[0]['releases'][0]['versionCodes'], ['109'])
        self.assertEqual(self.writes[0]['releases'][0]['status'], 'completed')
        self.assign()
        self.assertEqual(len(self.writes), 1)

    def test_rejects_other_drafts_or_in_progress_releases(self):
        for release in ({'status': 'draft', 'name': 'other', 'versionCodes': ['108']},
                        {'status': 'inProgress', 'versionCodes': ['108']}):
            self.track['releases'] = [release]
            with self.assertRaisesRegex(ValueError, 'unapproved'):
                self.assign()
        self.assertEqual(self.writes, [])

    def test_reconciles_uncertain_response_without_repeating_put(self):
        def lost(url, token, body):
            self.put(url, token, body)
            raise TimeoutError()
        self.assertEqual(self.assign(put=lost)['version_code'], 109)
        self.assertEqual(len(self.writes), 1)

    def test_timeout_does_not_accept_partial_or_extra_release(self):
        def partial(_url, _token, body):
            self.track = {'track': body['track'], 'releases': [
                {'name': '1.0.109', 'status': 'completed', 'versionCodes': ['109']},
                {'name': 'other', 'status': 'draft', 'versionCodes': ['108']},
            ]}
            raise TimeoutError()
        with self.assertRaisesRegex(ValueError, 'uncertain'):
            self.assign(put=partial)

    def test_existing_completed_version_does_not_hide_approved_draft(self):
        self.track['releases'][0]['versionCodes'] = ['100', '109']
        self.track['releases'][0]['name'] = '1.0.109'
        self.assign()
        self.assertEqual(len(self.writes), 1)
        self.assertEqual(len(self.track['releases']), 1)

    def test_dev_targets_internal_and_never_uses_production(self):
        self.track = {'track': 'internal', 'releases': [{'status': 'completed', 'versionCodes': ['17', '100']}]}
        def fetch(url, token):
            if url.endswith('/tracks/internal'):
                return self.track
            return self.fetch(url, token)
        result = module.assign('edit-1', 'dev', '109', self.sha, 'token', fetch=fetch, put=self.put)
        self.assertEqual(result['track'], 'internal')
        self.assertEqual(result['version_codes'], [17, 109])
        self.assertEqual(self.writes[0]['track'], 'internal')

    def test_unobserved_timeout_does_not_repeat_update(self):
        attempts = []
        def lost(*_args):
            attempts.append(1)
            raise TimeoutError()
        with self.assertRaisesRegex(ValueError, 'uncertain'):
            self.assign(put=lost)
        self.assertEqual(len(attempts), 1)

    def test_rejects_unexpected_bundle_hash(self):
        with self.assertRaisesRegex(ValueError, 'expected bundle'):
            module.assign('edit-1', 'ua', '109', 'b' * 64, 'token', fetch=self.fetch, put=self.put)
        self.assertEqual(self.writes, [])
