import importlib.util
import unittest
from pathlib import Path
from urllib.parse import urlsplit

spec = importlib.util.spec_from_file_location('ios_store_floor', Path(__file__).with_name('ios-store-floor.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class IosStoreFloorTest(unittest.TestCase):
    def fetcher(self, *, builds=None, uploads=None, next_link=None):
        def fetch(url, token):
            self.assertEqual(token, 'test-token')
            path = urlsplit(url).path
            if path == '/v1/apps':
                data = [{'id': '123', 'attributes': {'bundleId': module.BUNDLE_ID}}]
            elif path.endswith('/builds'):
                data = [{'attributes': {'version': item}} for item in (builds or [])]
            else:
                data = [{'attributes': {'cfBundleVersion': item}} for item in (uploads or [])]
            return {'data': data, 'links': {'next': next_link if path.endswith('/builds') else None}}
        return fetch

    def test_floor_includes_pending_uploads(self):
        self.assertEqual(module.next_floor('test-token', self.fetcher(builds=['10101'], uploads=['10108'])), 109)

    def test_floor_accounts_for_actual_legacy_builds(self):
        self.assertEqual(module.next_floor('test-token', self.fetcher(builds=['77', '10101'], uploads=['8'])), 102)
        self.assertEqual(module.next_floor('test-token', self.fetcher(builds=['8', '77', '100'])), 1)

    def test_rejects_unknown_build_format_or_empty_history(self):
        for builds, uploads in [([], []), (['1.2.3'], []), (['10101'], ['invalid']), (['10101'], ['102100000000']),
                                (['10101'], ['001']), (['10101'], ['1000']), (['0'], [])]:
            with self.subTest(builds=builds, uploads=uploads), self.assertRaises(ValueError):
                module.next_floor('test-token', self.fetcher(builds=builds, uploads=uploads))

    def test_paginates_without_following_external_or_repeated_links(self):
        path = '/v1/apps/123/builds'
        page_two = module.API + path + '?cursor=2'
        calls = []

        def fetch(url, token):
            calls.append(url)
            if len(calls) == 1:
                return {'data': [{'value': 1}], 'links': {'next': page_two}}
            return {'data': [{'value': 2}], 'links': {'next': None}}

        self.assertEqual(list(module.pages(path, 'test-token', fetch)), [{'value': 1}, {'value': 2}])
        for link in ['https://other.example/v1/apps/123/builds', page_two]:
            with self.subTest(link=link), self.assertRaises(ValueError):
                list(module.pages(path, 'test-token', lambda url, token: {'data': [], 'links': {'next': link}}))

    def test_rejects_wrong_app_identity_and_bad_response(self):
        for data in [[], [{'id': '123', 'attributes': {'bundleId': 'other'}}]]:
            with self.subTest(data=data), self.assertRaises(ValueError):
                module.next_floor('test-token', lambda url, token: {'data': data, 'links': {}})
        with self.assertRaises(ValueError):
            module.next_floor('test-token', lambda url, token: {'data': []})


if __name__ == '__main__':
    unittest.main()
