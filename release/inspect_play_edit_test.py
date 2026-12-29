import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('inspect_play_edit', Path(__file__).with_name('inspect-play-edit.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class InspectPlayEditTest(unittest.TestCase):
    def fetcher(self, *, edit=None, apks=None, bundles=None, tracks=None):
        responses = {
            'edit-1': edit if edit is not None else {'id': 'edit-1'},
            'apks': apks if apks is not None else {'apks': [{'versionCode': 17}]},
            'bundles': bundles if bundles is not None else {'bundles': [{'versionCode': 100}]},
            'tracks': tracks if tracks is not None else {'tracks': [{'track': 'production', 'releases': [{'status': 'draft', 'versionCodes': ['108']}]}]},
        }

        def fetch(url, token):
            self.assertEqual(token, 'test-token')
            self.assertTrue(url.startswith(module.ROOT + '/edit-1'))
            return responses[url.rsplit('/', 1)[-1]]
        return fetch

    def test_summarizes_current_edit_without_claiming_full_history(self):
        result = module.inspect_edit('edit-1', 'test-token', self.fetcher())
        self.assertEqual(result['current_version_codes'], [17, 100, 108])
        self.assertEqual(result['tracks'][0]['releases'][0]['status'], 'draft')
        self.assertFalse(result['complete_store_history_verified'])
        self.assertFalse(result['console_pending_changes_verified'])

    def test_rejects_mismatched_edit_malformed_lists_and_codes(self):
        cases = [
            {'edit': {'id': 'other'}},
            {'apks': {'apks': 'bad'}},
            {'bundles': {'bundles': [{'versionCode': True}]}},
            {'tracks': {'tracks': [{'track': 'production', 'releases': [{'status': 'completed', 'versionCodes': ['001']}]}]}},
            {'tracks': {'tracks': [], 'nextPageToken': 'unknown'}},
        ]
        for overrides in cases:
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                module.inspect_edit('edit-1', 'test-token', self.fetcher(**overrides))

    def test_rejects_untrusted_edit_or_token(self):
        for edit, token in [('../other', 'token'), ('edit-1', ''), ('edit-1', 'bad\nheader')]:
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                module.inspect_edit(edit, token, self.fetcher())


if __name__ == '__main__':
    unittest.main()
