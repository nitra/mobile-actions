import importlib.util
import io
import json
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('play_retry_scan', Path(__file__).with_name('scan-play-retries.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ScanPlayRetriesTest(unittest.TestCase):
    def setUp(self):
        self.owner = {'platform': 'android', 'environment': 'ua', 'sourceSha': 'a' * 40, 'runId': 'run-1'}
        self.digest = 'b' * 64
        self.record = {**self.owner, 'artifactSha256': self.digest, 'editId': 'edit-1', 'versionCodes': [100, 109]}
        self.objects = {
            'android/109.json': self.owner,
            'android-upload-attempts/109.json': {**self.owner, 'artifactSha256': self.digest},
            'android-commit-attempts/109/1.json': self.record,
            'android-commit-attempts/109/1-not-committed.json': {'reason': 'CHANGES_ALREADY_IN_REVIEW'},
        }

    def scan(self):
        return module.scan('token', listing=lambda _token: [k for k in self.objects if k.startswith('android-commit-')],
                           get=lambda name, _token: self.objects.get(name))

    def test_only_confirmed_conflict_with_matching_reservation_is_pending(self):
        result = self.scan()
        self.assertEqual(result['pending'], [{'number': '109', 'environment': 'ua', 'sourceSha': 'a' * 40,
                                              'runId': 'run-1', 'sha256': self.digest}])
        self.assertEqual(result['unresolved'], [])
        self.objects['android-upload-attempts/109.json']['artifactSha256'] = 'c' * 64
        self.assertEqual(self.scan(), {'pending': [], 'unresolved': ['109']})

    def test_success_and_uncertain_outcomes_do_not_retry(self):
        del self.objects['android-commit-attempts/109/1-not-committed.json']
        self.assertEqual(self.scan(), {'pending': [], 'unresolved': ['109']})
        self.objects['android-commit-attempts/109/1-committed.json'] = {'editId': 'edit-1'}
        self.assertEqual(self.scan(), {'pending': [], 'unresolved': []})
        self.objects['android-commit-attempts/109/1-not-committed.json'] = {'reason': 'CHANGES_ALREADY_IN_REVIEW'}
        self.assertEqual(self.scan(), {'pending': [], 'unresolved': ['109']})

    def test_rejects_malformed_names_and_gaps(self):
        self.objects['android-commit-attempts/unexpected'] = {}
        with self.assertRaisesRegex(ValueError, 'marker name'):
            self.scan()
        del self.objects['android-commit-attempts/unexpected']
        self.objects['android-commit-attempts/109/3.json'] = self.record
        self.assertEqual(self.scan(), {'pending': [], 'unresolved': ['109']})

    def test_lists_all_pages_and_rejects_a_repeated_cursor(self):
        class Response(io.BytesIO):
            def __enter__(self):
                return self
            def __exit__(self, *_args):
                self.close()
        class Opener:
            def __init__(self, repeat=False):
                self.urls = []
                self.repeat = repeat
            def open(self, request, timeout):
                self.urls.append(request.full_url)
                token = 'page-2' if len(self.urls) == 1 or self.repeat else None
                return Response(json.dumps({'items': [{'name': f'android-commit-attempts/item-{len(self.urls)}'}],
                                            'nextPageToken': token}).encode())
        opener = Opener()
        with patch.object(module.urllib.request, 'build_opener', return_value=opener):
            self.assertEqual(list(module.list_objects('token')), ['android-commit-attempts/item-1', 'android-commit-attempts/item-2'])
        self.assertIn('pageToken=page-2', opener.urls[1])
        with patch.object(module.urllib.request, 'build_opener', return_value=Opener(repeat=True)):
            with self.assertRaisesRegex(ValueError, 'pagination token'):
                list(module.list_objects('token'))


if __name__ == '__main__':
    unittest.main()
