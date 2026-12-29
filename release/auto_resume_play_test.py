import importlib.util
import subprocess
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('auto_resume_play', Path(__file__).with_name('auto-resume-play.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class AutoResumePlayTest(unittest.TestCase):
    def setUp(self):
        self.item = {'number': '109', 'environment': 'ua', 'sourceSha': 'a' * 40, 'runId': 'original-run',
                     'sha256': 'b' * 64}
        self.environment = {'MOBILE_GCS_ACCESS_TOKEN': 'gcs', 'MOBILE_PLAY_ACCESS_TOKEN': 'play',
                            'MOBILE_PLAY_LOCK_ACCESS_TOKEN': 'lock'}

    def test_resumes_with_original_identity_under_lock_without_upload(self):
        def run(command, *, env, capture_output, check):
            self.assertTrue(capture_output)
            self.assertFalse(check)
            self.assertTrue(command[1].endswith('with-play-lock.py'))
            self.assertTrue(command[4].endswith('resume-play-commit.py'))
            self.assertNotIn('upload', ' '.join(command))
            self.assertEqual((env['MOBILE_SOURCE_SHA'], env['MOBILE_RUN_ID'], env['MOBILE_MOBILE_ENV']),
                             ('a' * 40, 'original-run', 'ua'))
            return subprocess.CompletedProcess(command, 75)
        module.resume_pending(self.environment, scan=lambda _token: {'pending': [self.item], 'unresolved': []}, run=run)

    def test_ambiguous_marker_stops_before_any_retry(self):
        def run(*_args, **_kwargs):
            self.fail('unexpected retry')
        with self.assertRaisesRegex(ValueError, 'reconciliation'):
            module.resume_pending(self.environment, scan=lambda _token: {'pending': [self.item], 'unresolved': ['110']},
                                  run=run)

    def test_failed_retry_stops_following_items(self):
        calls = []
        def run(command, **_kwargs):
            calls.append(command)
            return subprocess.CompletedProcess(command, 1)
        with self.assertRaisesRegex(ValueError, 'reconcile lock'):
            module.resume_pending(self.environment, scan=lambda _token: {'pending': [self.item, self.item],
                                                                          'unresolved': []}, run=run)
        self.assertEqual(len(calls), 1)


if __name__ == '__main__':
    unittest.main()
