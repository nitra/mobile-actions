"""Exercise the shared layout in an isolated configuration process."""
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class SharedStorageTest(unittest.TestCase):
    def test_scoped_record_and_lock_paths(self):
        code = '''import json, mobile_config as c
print(json.dumps([c.RESERVATIONS_BUCKET, c.record_name("android/109.json"),
 c.record_name("android-commit-attempts/109/1.json"), c.record_name("ios-upload-attempts/109.json"),
 c.lock_name("android"), c.lock_name("ios")]))'''
        env = {**os.environ, 'MOBILE_CONFIG': str(ROOT / 'tests/mobile.shared.json'), 'PYTHONPATH': str(ROOT / 'release')}
        result = json.loads(subprocess.check_output([sys.executable, '-c', code], env=env))
        self.assertEqual(result, ['example-shared-release', 'apps/example/android/records/reservations/109.json',
                                  'apps/example/android/records/commit-attempts/109/1.json',
                                  'apps/example/ios/records/upload-attempts/109.json',
                                  'apps/example/android/locks/com.example.app.json',
                                  'apps/example/ios/locks/com.example.app.json'])


    def test_ios_lock_uses_ios_scope_with_shared_bucket(self):
        code = r'''import importlib.util, json
from pathlib import Path
spec = importlib.util.spec_from_file_location('ios_lock', Path('release/with-ios-lock.py'))
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps([m.BUCKET, m.storage.acquire.keywords['lock'], m.storage.release.keywords['lock']]))'''
        env = {**os.environ, 'MOBILE_CONFIG': str(ROOT / 'tests/mobile.shared.json'), 'PYTHONPATH': str(ROOT / 'release')}
        values = json.loads(subprocess.check_output([sys.executable, '-c', code], cwd=ROOT, env=env))
        self.assertEqual(values, ['example-shared-release', 'apps/example/ios/locks/com.example.app.json',
                                  'apps/example/ios/locks/com.example.app.json'])

    def test_upload_claim_uses_same_scoped_reservation(self):
        code = r'''import importlib.util, json, urllib.parse
from pathlib import Path
spec = importlib.util.spec_from_file_location('upload', Path('release/upload-ios-ipa.py'))
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
urls = []
def request(url, token, *, data=None):
    urls.append(url)
    if data is None: return {'platform': 'android', 'environment': 'dev', 'sourceSha': 'a' * 40, 'runId': 'run-1'}
    return {'name': urllib.parse.parse_qs(urllib.parse.urlparse(url).query)['name'][0], 'generation': '1'}
m.claim_upload('109', 'dev', 'a' * 40, 'run-1', 'b' * 64, 'token', platform='android', request=request)
print(json.dumps(urls))'''
        env = {**os.environ, 'MOBILE_CONFIG': str(ROOT / 'tests/mobile.shared.json'), 'PYTHONPATH': str(ROOT / 'release')}
        urls = json.loads(subprocess.check_output([sys.executable, '-c', code], cwd=ROOT, env=env))
        self.assertIn('apps%2Fexample%2Fandroid%2Frecords%2Freservations%2F109.json', urls[0])
        self.assertIn('apps%2Fexample%2Fandroid%2Frecords%2Fupload-attempts%2F109.json', urls[1])
        self.assertIn('ifGenerationMatch=0', urls[1])


if __name__ == '__main__':
    unittest.main()
