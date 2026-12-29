import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('resume_play_commit', Path(__file__).with_name('resume-play-commit.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ResumePlayCommitTest(unittest.TestCase):
    def setUp(self):
        self.sha = 'a' * 40
        self.digest = 'b' * 64
        self.expected = {'platform': 'android', 'environment': 'ua', 'sourceSha': self.sha, 'runId': 'run-1'}
        self.attempt = {**self.expected, 'artifactSha256': self.digest, 'editId': 'edit-1', 'versionCodes': [100, 109]}
        self.objects = {'android/109.json': self.expected,
                        'android-upload-attempts/109.json': {**self.expected, 'artifactSha256': self.digest},
                        'android-commit-attempts/109/1.json': self.attempt,
                        'android-commit-attempts/109/1-not-committed.json': {'reason': 'CHANGES_ALREADY_IN_REVIEW'}}
        self.events = []
        self.track = {'track': 'production', 'releases': [{'name': '1.0.109', 'status': 'completed',
                                                            'versionCodes': ['100', '109']}]}

    def get(self, name, token):
        self.assertEqual(token, 'gcs-token')
        return self.objects.get(name)

    def last(self, number, environment, sha, run_id, digest, token):
        return module.latest_safe_attempt(number, environment, sha, run_id, digest, token, get=self.get)

    def get_edit(self, edit, token):
        self.events.append(('edit', edit))
        return {'id': edit}

    def fetch(self, url, token):
        self.assertTrue(url.endswith('/edit-1/tracks/production'))
        return self.track

    def commit(self, edit, environment, number, digest, codes, token, sha, run_id, gcs):
        self.events.append(('commit', edit, codes))
        return {'edit_id': edit, 'committed': True, 'review_or_publication_verified': False}

    def resume(self, **overrides):
        opts = {'last_attempt': self.last, 'get_edit': self.get_edit, 'fetch': self.fetch, 'commit': self.commit}
        opts.update(overrides)
        return module.resume('109', 'ua', self.digest, 'play-token', self.sha, 'run-1', 'gcs-token', '123', **opts)

    def test_retries_exact_existing_edit_only_after_proven_non_commit(self):
        result = self.resume()
        self.assertEqual(result['status'], 'commit_attempted')
        self.assertTrue(result['commit']['committed'])
        self.assertEqual(self.events, [('edit', 'edit-1'), ('commit', 'edit-1', ['100', '109'])])

    def test_missing_edit_requires_store_reconciliation(self):
        with self.assertRaisesRegex(ValueError, 'reconcile store state'):
            self.resume(get_edit=lambda *_: None)
        self.assertEqual(self.events, [])

    def test_unresolved_attempt_or_changed_track_never_commits(self):
        del self.objects['android-commit-attempts/109/1-not-committed.json']
        with self.assertRaisesRegex(ValueError, 'unresolved'):
            self.resume()
        self.assertEqual(self.events, [])
        self.objects['android-commit-attempts/109/1-not-committed.json'] = {'reason': 'CHANGES_ALREADY_IN_REVIEW'}
        self.track['releases'][0]['versionCodes'] = ['100', '110']
        with self.assertRaisesRegex(ValueError, 'track changed'):
            self.resume()
        self.assertEqual(self.events, [('edit', 'edit-1')])

    def test_latest_attempt_must_match_reservation_and_have_safe_outcome(self):
        self.objects['android-commit-attempts/109/2.json'] = self.attempt.copy()
        with self.assertRaisesRegex(ValueError, 'unresolved'):
            self.resume()
        self.objects['android-commit-attempts/109/2-not-committed.json'] = {'reason': 'CHANGES_ALREADY_IN_REVIEW'}
        self.assertEqual(self.last('109', 'ua', self.sha, 'run-1', self.digest, 'gcs-token')['editId'], 'edit-1')

    def test_changed_retained_versions_are_rejected(self):
        self.track['releases'][0]['versionCodes'] = ['99', '109']
        with self.assertRaisesRegex(ValueError, 'track changed'):
            self.resume()
        self.assertEqual(self.events, [('edit', 'edit-1')])

    def test_requires_lock_before_reading_any_state(self):
        with self.assertRaisesRegex(ValueError, 'missing lock'):
            module.resume('109', 'ua', self.digest, 'play-token', self.sha, 'run-1', 'gcs-token', '',
                          last_attempt=self.last, get_edit=self.get_edit, fetch=self.fetch, commit=self.commit)
        self.assertEqual(self.events, [])
