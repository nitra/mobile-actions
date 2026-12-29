import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('inspect_play_release', Path(__file__).with_name('inspect-play-release.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class InspectPlayReleaseTest(unittest.TestCase):
    def setUp(self):
        self.response = {'releases': [{'track': 'production', 'releaseLifecycleState': 'RELEASE_LIFECYCLE_STATE_PUBLISHED',
                                       'activeArtifacts': [{'versionCode': 109}]}]}

    def fetch(self, url, token):
        self.assertEqual(token, 'token')
        self.assertEqual(url, module.ROOT + '/production/releases')
        return self.response

    def test_published_state_does_not_claim_full_rollout(self):
        result = module.inspect('ua', '109', 'token', self.fetch)
        self.assertEqual(result['matches'][0]['state'], 'RELEASE_LIFECYCLE_STATE_PUBLISHED')
        self.assertFalse(result['full_rollout_verified'])
        self.assertFalse(result['device_availability_verified'])
        self.assertFalse(result['console_pending_changes_verified'])
        self.assertEqual(module.inspect('ua', '110', 'token', self.fetch)['matches'], [])

    def test_dev_reads_google_play_qa_track(self):
        def fetch(url, token):
            self.assertEqual(url, module.ROOT + '/internal/releases')
            return {'releases': [{'track': 'internal', 'releaseLifecycleState': 'RELEASE_LIFECYCLE_STATE_IN_REVIEW',
                                  'activeArtifacts': [{'versionCode': 109}]}]}
        result = module.inspect('dev', '109', 'token', fetch)
        self.assertEqual(result['track'], 'internal')
        self.assertEqual(result['matches'][0]['state'], 'RELEASE_LIFECYCLE_STATE_IN_REVIEW')

    def test_rejects_unexpected_track_state_and_artifact(self):
        item = self.response['releases'][0]
        for field, value in [('track', 'internal'), ('releaseLifecycleState', 'NEW_UNKNOWN_STATE'),
                             ('activeArtifacts', [{'versionCode': True}])]:
            before = item[field]
            item[field] = value
            with self.assertRaises(ValueError):
                module.inspect('ua', '109', 'token', self.fetch)
            item[field] = before
        with self.assertRaises(ValueError):
            module.inspect('ua', '109', 'bad\ntoken', self.fetch)
