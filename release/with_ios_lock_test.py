import importlib.util
import io
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('with_ios_lock', Path(__file__).with_name('with-ios-lock.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class WithIosLockTest(unittest.TestCase):
    def setUp(self):
        self.owner = {'environment': 'ua', 'sourceSha': 'a' * 40, 'runId': 'run-1'}
        self.calls = []

    def acquire(self, token, owner, *, bucket):
        self.assertEqual((token, owner, bucket), ('lock-token', self.owner, 'example-ios-locks'))
        self.calls.append('acquire')
        return '456'

    def release(self, token, generation, *, bucket):
        self.assertEqual((token, generation, bucket), ('lock-token', '456', 'example-ios-locks'))
        self.calls.append('release')

    def test_runs_and_releases_after_success_without_passing_lock_token(self):
        def run(args, *, env, check):
            self.assertEqual(args, ['publish'])
            self.assertFalse(check)
            self.assertNotIn('MOBILE_IOS_LOCK_ACCESS_TOKEN', env)
            self.assertEqual(env['MOBILE_IOS_LOCK_GENERATION'], '456')
            self.calls.append('run')
            return subprocess.CompletedProcess(args, 0)
        module.locked_run(['publish'], 'lock-token', self.owner, acquire=self.acquire, release=self.release,
                          run=run, env={'MOBILE_IOS_LOCK_ACCESS_TOKEN': 'lock-token'})
        self.assertEqual(self.calls, ['acquire', 'run', 'release'])

    def test_failed_or_uncertain_child_keeps_lock(self):
        def run(args, **_kwargs):
            self.calls.append('run')
            return subprocess.CompletedProcess(args, 1)
        with self.assertRaisesRegex(ValueError, 'lock retained'):
            module.locked_run(['publish'], 'lock-token', self.owner, acquire=self.acquire, release=self.release, run=run)
        self.assertEqual(self.calls, ['acquire', 'run'])

    def test_dev_cannot_take_production_lock(self):
        with self.assertRaisesRegex(ValueError, 'Invalid iOS production lock'):
            module.locked_run(['publish'], 'lock-token', {**self.owner, 'environment': 'dev'}, acquire=self.acquire)
        self.assertEqual(self.calls, [])

    def test_release_cli_requires_a_valid_generation(self):
        spec = importlib.util.spec_from_file_location('ios_review_guard', Path(__file__).with_name('submit-ios-review.py'))
        guard = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(guard)
        guard.require_ios_lock({'MOBILE_IOS_LOCK_GENERATION': '456'})
        for value in (None, '', '0', '../123', '1\n'):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, 'Missing iOS production lock'):
                guard.require_ios_lock({'MOBILE_IOS_LOCK_GENERATION': value})

    def test_cloud_lock_uses_ios_bucket_and_generation_preconditions(self):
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
                    return Response(json.dumps({'name': module.storage.LOCK, 'generation': '456'}).encode())
                response = Response(b'')
                response.status = 204
                return response
        with patch.object(module.storage.urllib.request, 'build_opener', return_value=Opener()):
            generation = module.storage.acquire('lock-token', self.owner, bucket=module.BUCKET)
            module.storage.release('lock-token', generation, bucket=module.BUCKET)
        self.assertTrue(all('/b/example-ios-locks/o' in request.full_url for request in requests))
        self.assertIn('ifGenerationMatch=0', requests[0].full_url)
        self.assertIn('ifGenerationMatch=456', requests[1].full_url)


if __name__ == '__main__':
    unittest.main()
