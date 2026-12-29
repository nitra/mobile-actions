import importlib.util
import io
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('with_play_lock', Path(__file__).with_name('with-play-lock.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class WithPlayLockTest(unittest.TestCase):
    def setUp(self):
        self.owner = {'environment': 'ua', 'sourceSha': 'a' * 40, 'runId': 'run-1'}
        self.calls = []

    def acquire(self, token, owner):
        self.assertEqual((token, owner), ('lock-token', self.owner))
        self.calls.append('acquire')
        return '123'

    def release(self, token, generation):
        self.assertEqual((token, generation), ('lock-token', '123'))
        self.calls.append('release')

    def run_child(self, args, *, env, check):
        self.assertEqual((args, check), (['release-command'], False))
        self.assertNotIn('MOBILE_PLAY_LOCK_ACCESS_TOKEN', env)
        self.assertEqual(env['MOBILE_PLAY_LOCK_GENERATION'], '123')
        self.calls.append('run')
        return subprocess.CompletedProcess(args, 0)

    def test_cloud_requests_use_atomic_creation_and_generation_checked_deletion(self):
        requests = []
        class Response(io.BytesIO):
            status = 200
            def __enter__(self):
                return self
            def __exit__(self, *_args):
                self.close()
        class Opener:
            def open(self, request, timeout):
                requests.append(request)
                if request.get_method() == 'POST':
                    return Response(json.dumps({'name': module.LOCK, 'generation': '123'}).encode())
                result = Response(b'')
                result.status = 204
                return result
        with patch.object(module.urllib.request, 'build_opener', return_value=Opener()):
            generation = module.acquire('lock-token', self.owner)
            module.release('lock-token', generation)
        self.assertIn('ifGenerationMatch=0', requests[0].full_url)
        self.assertEqual(requests[0].get_method(), 'POST')
        self.assertIn('ifGenerationMatch=123', requests[1].full_url)
        self.assertEqual(requests[1].get_method(), 'DELETE')

    def test_runs_and_releases_only_after_success(self):
        module.locked_run(['release-command'], 'lock-token', self.owner, acquire_lock=self.acquire,
                          release_lock=self.release, run=self.run_child, env={'MOBILE_PLAY_LOCK_ACCESS_TOKEN': 'lock-token'})
        self.assertEqual(self.calls, ['acquire', 'run', 'release'])

    def test_known_review_wait_releases_lock_only_with_matching_durable_receipt(self):
        marker = 'android-commit-attempts/109/1'
        digest = 'b' * 64
        expected = {'platform': 'android', **self.owner, 'artifactSha256': digest, 'editId': 'edit-1',
                    'versionCodes': [100, 109]}
        objects = {marker + '.json': expected, marker + '-not-committed.json': {'reason': 'CHANGES_ALREADY_IN_REVIEW'}}
        def get(name, token):
            self.assertEqual(token, 'gcs-token')
            return objects.get(name)
        def run(args, *, env, check):
            self.calls.append('run')
            Path(env['MOBILE_PLAY_WAIT_RECEIPT']).write_text(json.dumps({
                'marker': marker, 'editId': 'edit-1', 'number': '109', 'artifactSha256': digest,
            }))
            return subprocess.CompletedProcess(args, 75)
        def verify(receipt, owner, token):
            return module.verified_review_wait(receipt, owner, token, get=get)
        result = module.locked_run(['release-command'], 'lock-token', self.owner, acquire_lock=self.acquire,
                                   release_lock=self.release, run=run, verify_wait=verify,
                                   env={'MOBILE_GCS_ACCESS_TOKEN': 'gcs-token'})
        self.assertEqual(result, 75)
        self.assertEqual(self.calls, ['acquire', 'run', 'release'])

    def test_review_wait_without_matching_non_commit_record_retains_lock(self):
        def run(args, *, env, check):
            Path(env['MOBILE_PLAY_WAIT_RECEIPT']).write_text(json.dumps({
                'marker': 'android-commit-attempts/109/1', 'editId': 'edit-1',
                'number': '109', 'artifactSha256': 'b' * 64,
            }))
            return subprocess.CompletedProcess(args, 75)
        def verify(receipt, owner, token):
            return module.verified_review_wait(receipt, owner, token, get=lambda *_: None)
        with self.assertRaisesRegex(ValueError, 'lock retained'):
            module.locked_run(['release-command'], 'lock-token', self.owner, acquire_lock=self.acquire,
                              release_lock=self.release, run=run, verify_wait=verify,
                              env={'MOBILE_GCS_ACCESS_TOKEN': 'gcs-token'})
        self.assertEqual(self.calls, ['acquire'])

    def test_failed_release_retains_lock(self):
        def fail(args, **_kwargs):
            self.calls.append('run')
            return subprocess.CompletedProcess(args, 1)
        with self.assertRaisesRegex(ValueError, 'lock retained'):
            module.locked_run(['release-command'], 'lock-token', self.owner, acquire_lock=self.acquire,
                              release_lock=self.release, run=fail)
        self.assertEqual(self.calls, ['acquire', 'run'])

    def test_uncertain_acquire_never_runs_child(self):
        def uncertain(*_args):
            raise TimeoutError()
        with self.assertRaises(TimeoutError):
            module.locked_run(['release-command'], 'lock-token', self.owner, acquire_lock=uncertain,
                              release_lock=self.release, run=self.run_child)
        self.assertEqual(self.calls, [])

    def test_invalid_owner_never_acquires_lock(self):
        with self.assertRaises(ValueError):
            module.locked_run(['release-command'], 'bad\ntoken', self.owner, acquire_lock=self.acquire,
                              release_lock=self.release, run=self.run_child)
        self.assertEqual(self.calls, [])
