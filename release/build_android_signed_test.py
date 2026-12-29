import base64
import importlib.util
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('build_android_signed', Path(__file__).with_name('build-android-signed.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class AndroidSignedBuildTest(unittest.TestCase):
    def setUp(self):
        self.secret = {
            'keystore_base64': base64.b64encode(b'test keystore').decode(),
            'store_password': 'store-pass',
            'key_alias': 'upload',
            'key_password': 'key-pass',
        }

    def test_creates_private_keystore_and_cleans_up(self):
        with tempfile.TemporaryDirectory() as root:
            def runner(command, *, cwd, env, check):
                store = Path(env['MOBILE_ANDROID_STORE_FILE'])
                self.assertEqual(store.read_bytes(), b'test keystore')
                self.assertEqual(store.stat().st_mode & 0o777, 0o600)
                self.assertEqual(store.parent.stat().st_mode & 0o777, 0o700)
                self.assertEqual(env['MOBILE_ANDROID_KEY_ALIAS'], 'upload')
                self.assertEqual(env['MOBILE_REQUIRE_ANDROID_SIGNING'], 'true')
                self.assertNotIn('MOBILE_RELEASE_ACCESS_TOKEN', env)
                self.assertNotIn('INFISICAL_TOKEN', env)
                self.assertNotIn('ACTIONS_ID_TOKEN_REQUEST_TOKEN', env)
                self.assertNotIn('ACTIONS_ID_TOKEN_REQUEST_URL', env)
                for name in module.SIGNING_ENV.values():
                    self.assertNotIn(name, env)
                self.assertEqual(command, ['./gradlew', '--no-daemon', 'bundleRelease'])
                self.assertEqual(cwd, 'app/android')
                self.assertTrue(check)

            values = {name: self.secret[field] for field, name in module.SIGNING_ENV.items()}
            sensitive = {'MOBILE_RELEASE_ACCESS_TOKEN': 'test-token', 'INFISICAL_TOKEN': 'test-token',
                         'ACTIONS_ID_TOKEN_REQUEST_TOKEN': 'test-token', 'ACTIONS_ID_TOKEN_REQUEST_URL': 'test-url'}
            with patch.dict(os.environ, {**sensitive, **values}):
                module.signed_build(self.secret, root, runner=runner)
            self.assertEqual(list(Path(root).iterdir()), [])

    def test_cleans_up_when_build_fails(self):
        def fail(*args, **kwargs):
            raise subprocess.CalledProcessError(1, args[0])

        with tempfile.TemporaryDirectory() as root:
            with self.assertRaises(subprocess.CalledProcessError):
                module.signed_build(self.secret, root, runner=fail)
            self.assertEqual(list(Path(root).iterdir()), [])

    def test_rejects_bad_secret_before_running_build(self):
        cases = [
            {**self.secret, 'key_password': ''},
            {**self.secret, 'store_password': 'bad\nvalue'},
            {**self.secret, 'keystore_base64': 'not base64'},
            {**self.secret, 'unexpected': 'value'},
        ]
        with tempfile.TemporaryDirectory() as root:
            for secret in cases:
                with self.subTest(secret=secret), self.assertRaises(ValueError):
                    module.signed_build(secret, root, runner=lambda *args, **kwargs: self.fail('unexpected build'))
            self.assertEqual(list(Path(root).iterdir()), [])

    def test_reads_only_the_named_signing_values(self):
        environment = {name: self.secret[field] for field, name in module.SIGNING_ENV.items()}
        environment['UNRELATED_SECRET'] = 'not-read'
        self.assertEqual(module.load_secret(environment), self.secret)

    def test_missing_signing_value_fails_without_exposing_values(self):
        environment = {name: self.secret[field] for field, name in module.SIGNING_ENV.items()}
        del environment['ANDROID_KEY_PASSWORD']
        with self.assertRaisesRegex(ValueError, 'Missing Android signing secret'):
            module.load_secret(environment)


if __name__ == '__main__':
    unittest.main()
