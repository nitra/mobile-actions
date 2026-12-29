import importlib.util
import json
import unittest
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).parent


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, HERE / file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


scanner = load('ios_scan_test', 'scan-ios-deliveries.py')
recovery = load('ios_recovery_test', 'auto-resume-ios.py')
OWNER = {'platform': 'ios', 'environment': 'ua', 'sourceSha': 'a' * 40, 'runId': '12-1'}
UPLOAD = {**OWNER, 'artifactSha256': 'b' * 64}
ITEM = {'number': '102', 'environment': 'ua', 'sourceSha': 'a' * 40, 'runId': '12-1', 'sha256': 'b' * 64}


class ScanTest(unittest.TestCase):
    def test_only_confirmed_upload_without_delivery_is_pending(self):
        objects = {'ios/102.json': OWNER, 'ios-upload-attempts/102.json': UPLOAD,
                   'ios-upload-complete/102.json': UPLOAD}
        def scan():
            return scanner.scan('token', listing=lambda token, prefix: ['ios-upload-attempts/102.json'],
                                get=lambda name, token: objects.get(name))
        self.assertEqual(scan(), {'pending': [ITEM], 'unresolved': []})
        objects['ios-delivery-complete/102.json'] = UPLOAD
        self.assertEqual(scan(), {'pending': [], 'unresolved': []})
        del objects['ios-upload-complete/102.json']
        self.assertEqual(scan(), {'pending': [], 'unresolved': ['102']})

    def test_inconsistent_receipt_is_unresolved(self):
        objects = {'ios/102.json': OWNER, 'ios-upload-attempts/102.json': UPLOAD,
                   'ios-upload-complete/102.json': UPLOAD, 'ios-delivery-complete/102.json': {}}
        result = scanner.scan('token', listing=lambda token, prefix: ['ios-upload-attempts/102.json'],
                              get=lambda name, token: objects.get(name))
        self.assertEqual(result['unresolved'], ['102'])


class ResumeTest(unittest.TestCase):
    def test_wait_then_resume_under_lock_with_original_identity(self):
        calls = []
        def run(command, **kwargs):
            calls.append((command, kwargs['env']))
            return SimpleNamespace(returncode=0, stdout=json.dumps({'status': 'READY'}))
        recovery.resume_pending({'MOBILE_GCS_ACCESS_TOKEN': 'token'},
                                scan=lambda token: {'pending': [ITEM], 'unresolved': []}, run=run)
        self.assertEqual(calls[0][0][-2:], ['processing', '10102'])
        self.assertIn('with-ios-lock.py', calls[1][0][1])
        self.assertEqual(calls[1][1]['MOBILE_SOURCE_SHA'], OWNER['sourceSha'])
        self.assertEqual(calls[1][1]['MOBILE_RUN_ID'], OWNER['runId'])
        self.assertFalse(any('upload' in arg for command, _ in calls for arg in command))

    def test_waiting_and_unresolved_never_mutate(self):
        calls = []
        def run(command, **kwargs):
            calls.append(command)
            return SimpleNamespace(returncode=0, stdout='{"status":"WAITING"}')
        recovery.resume_pending({}, scan=lambda token: {'pending': [ITEM], 'unresolved': []}, run=run)
        self.assertEqual(len(calls), 1)
        with self.assertRaises(ValueError):
            recovery.resume_pending({}, scan=lambda token: {'pending': [ITEM], 'unresolved': ['103']}, run=run)
        self.assertEqual(len(calls), 1)


if __name__ == '__main__':
    unittest.main()
