import importlib.util
import unittest
from pathlib import Path
from urllib.parse import urlsplit

spec = importlib.util.spec_from_file_location('ios_processing', Path(__file__).with_name('inspect-ios-processing.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class InspectIosProcessingTest(unittest.TestCase):
    def fetcher(self, upload=None, build=None):
        def fetch(url, token):
            self.assertEqual(token, 'test-token')
            path = urlsplit(url).path
            if path == '/v1/apps':
                data = [{'id': '123', 'attributes': {'bundleId': 'com.example.app'}}]
            elif path.endswith('/builds'):
                data = [] if build is None else [{'id': 'b', 'attributes': {'version': '10109',
                        'processingState': build, 'expired': False}}]
            else:
                data = [] if upload is None else [{'id': 'u', 'attributes': {'cfBundleVersion': '10109',
                        'platform': 'IOS', 'state': {'state': upload}}}]
            return {'data': data, 'links': {}}
        return fetch

    def test_waits_until_processed_build_exists(self):
        for upload, build in [(None, None), ('PROCESSING', None), ('COMPLETE', None), ('COMPLETE', 'PROCESSING')]:
            with self.subTest(upload=upload, build=build):
                self.assertEqual(module.inspect('10109', 'test-token', self.fetcher(upload, build))['status'], 'WAITING')

    def test_accepts_valid_build_and_reports_failures(self):
        for upload, build, expected in [('COMPLETE', 'VALID', 'READY'), (None, 'VALID', 'READY'),
                                        ('FAILED', None, 'FAILED'), ('COMPLETE', 'INVALID', 'FAILED')]:
            with self.subTest(upload=upload, build=build):
                self.assertEqual(module.inspect('10109', 'test-token', self.fetcher(upload, build))['status'], expected)

    def test_rejects_unknown_states(self):
        with self.assertRaisesRegex(ValueError, 'upload state'):
            module.inspect('10109', 'test-token', self.fetcher('UNKNOWN', None))
        with self.assertRaisesRegex(ValueError, 'build state'):
            module.inspect('10109', 'test-token', self.fetcher('COMPLETE', 'UNKNOWN'))


if __name__ == '__main__':
    unittest.main()
