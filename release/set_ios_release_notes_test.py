import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('set_ios_release_notes', Path(__file__).with_name('set-ios-release-notes.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def listing(data):
    return {'data': data, 'links': {'next': None}}


class SetIosReleaseNotesTest(unittest.TestCase):
    def setUp(self):
        self.items = [{'id': 'loc-uk', 'attributes': {'locale': 'uk', 'whatsNew': ''}},
                      {'id': 'loc-en', 'attributes': {'locale': 'en-US', 'whatsNew': None}}]
        self.calls = []
        self.active = []

    def fetch(self, url, token):
        self.assertEqual(token, 'apple-token')
        path = url.removeprefix(module.api.API)
        if path.startswith('/v1/apps?'):
            return listing([{'id': 'app-1', 'attributes': {'bundleId': 'com.example.app'}}])
        if path.startswith('/v1/apps/app-1/appStoreVersions?'):
            return listing([{'id': 'version-1', 'attributes': {'platform': 'IOS', 'versionString': '1.0.109',
                                                                  'releaseType': 'AFTER_APPROVAL',
                                                                  'appVersionState': 'PREPARE_FOR_SUBMISSION'}}])
        if path.startswith('/v1/appStoreVersions/version-1/build?'):
            return {'data': {'id': 'build-1', 'attributes': {'version': '10109', 'processingState': 'VALID', 'expired': False}}}
        if path.startswith('/v1/appStoreVersions/version-1?'):
            return {'data': {'id': 'version-1', 'attributes': {'appVersionState': 'PREPARE_FOR_SUBMISSION'}}}
        if path.startswith('/v1/apps/app-1/reviewSubmissions?'):
            return listing(self.active)
        if path.startswith('/v1/appStoreVersions/version-1/appStoreVersionLocalizations?'):
            return listing(self.items)
        raise AssertionError(path)

    def send(self, path, token, body, method):
        self.assertEqual((token, method), ('apple-token', 'PATCH'))
        item_id = body['data']['id']
        self.calls.append((path, body))
        for item in self.items:
            if item['id'] == item_id:
                item['attributes']['whatsNew'] = body['data']['attributes']['whatsNew']
                return {'data': item}
        raise AssertionError(item_id)

    def update(self):
        return module.update('109', 'apple-token', fetch=self.fetch, send=self.send)

    def test_sets_approved_text_for_all_localizations_idempotently(self):
        result = self.update()
        self.assertEqual(result['locales'], ['en-US', 'uk'])
        self.assertTrue(result['release_notes_verified'])
        self.assertFalse(result['all_metadata_verified'])
        self.assertEqual(len(self.calls), 2)
        self.assertTrue(all(item['attributes']['whatsNew'] == module.NOTES for item in self.items))
        self.update()
        self.assertEqual(len(self.calls), 2)

    def test_rejects_active_review_and_duplicate_locales_before_mutation(self):
        self.active = [{'id': 'other', 'attributes': {'platform': 'IOS', 'state': 'IN_REVIEW'}}]
        with self.assertRaisesRegex(ValueError, 'active review'):
            self.update()
        self.active = []
        self.items[1]['attributes']['locale'] = 'uk'
        with self.assertRaisesRegex(ValueError, 'Invalid App Store localization'):
            self.update()
        self.assertEqual(self.calls, [])

    def test_detects_new_localization_during_update(self):
        def send(path, token, body, method):
            result = self.send(path, token, body, method)
            if len(self.calls) == 1:
                self.items.append({'id': 'loc-fr', 'attributes': {'locale': 'fr-FR', 'whatsNew': ''}})
            return result
        with self.assertRaisesRegex(ValueError, 'could not be verified'):
            module.update('109', 'apple-token', fetch=self.fetch, send=send)
