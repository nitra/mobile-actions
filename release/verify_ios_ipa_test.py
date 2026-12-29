import importlib.util
import json
import plistlib
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('verify_ios_ipa', Path(__file__).with_name('verify-ios-ipa.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class VerifyIpaTest(unittest.TestCase):
    def create_ipa(self, root, *, bundle_id='com.example.app', url=None, firebase_project='example-project'):
        path = Path(root) / 'App.ipa'
        info = {'CFBundleIdentifier': bundle_id, 'CFBundleShortVersionString': '1.0.109', 'CFBundleVersion': '10109'}
        firebase = {'BUNDLE_ID': 'com.example.app', 'PROJECT_ID': firebase_project, 'GOOGLE_APP_ID': module.FIREBASE_APP_ID}
        capacitor = {'appId': 'com.example.app', 'server': {'url': url or module.URLS['dev']}}
        with zipfile.ZipFile(path, 'w') as archive:
            archive.writestr('Payload/App.app/Info.plist', plistlib.dumps(info))
            archive.writestr('Payload/App.app/GoogleService-Info.plist', plistlib.dumps(firebase))
            archive.writestr('Payload/App.app/capacitor.config.json', json.dumps(capacitor))
        return path

    def test_accepts_matching_dev_and_ua(self):
        for environment in module.URLS:
            with self.subTest(environment=environment), tempfile.TemporaryDirectory() as root:
                path = self.create_ipa(root, url=module.URLS[environment])
                module.verify_ipa(path, environment, '109')

    def test_rejects_wrong_app_url_firebase_and_version(self):
        cases = [
            ({'bundle_id': 'cloud.other.app'}, 'dev', '109'),
            ({'url': module.URLS['ua']}, 'dev', '109'),
            ({'firebase_project': 'other-project'}, 'dev', '109'),
            ({}, 'dev', '110'),
            ({}, 'dev', '0109'),
        ]
        for overrides, environment, number in cases:
            with self.subTest(overrides=overrides, number=number), tempfile.TemporaryDirectory() as root:
                with self.assertRaises(ValueError):
                    module.verify_ipa(self.create_ipa(root, **overrides), environment, number)

    def test_bundled_build_requires_matching_assets(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'App.ipa'
            info = {'CFBundleIdentifier': module.BUNDLE_ID, 'CFBundleShortVersionString': '1.0.109', 'CFBundleVersion': '10109'}
            firebase = {'BUNDLE_ID': module.BUNDLE_ID, 'PROJECT_ID': module.mobile_config.GCP_PROJECT, 'GOOGLE_APP_ID': module.FIREBASE_APP_ID}
            with zipfile.ZipFile(path, 'w') as archive:
                archive.writestr('Payload/App.app/Info.plist', plistlib.dumps(info))
                archive.writestr('Payload/App.app/GoogleService-Info.plist', plistlib.dumps(firebase))
                archive.writestr('Payload/App.app/capacitor.config.json', json.dumps({'appId': module.BUNDLE_ID}))
                archive.writestr('Payload/App.app/public/index.html', '<html/>')
                archive.writestr('Payload/App.app/public/main.js', 'aiml.live')
            web = {'mode': 'bundled', 'environmentMarkers': {'dev': 'aiml.live', 'ua': 'abie.app'}}
            with patch.object(module.mobile_config, 'WEB', web):
                module.verify_ipa(path, 'dev', '109')
                with self.assertRaisesRegex(ValueError, 'environment marker'):
                    module.verify_ipa(path, 'ua', '109')

    def test_rejects_duplicate_info_plist(self):
        with tempfile.TemporaryDirectory() as root:
            path = self.create_ipa(root)
            with zipfile.ZipFile(path, 'a') as archive:
                archive.writestr('Payload/Other.app/Info.plist', plistlib.dumps({}))
            with self.assertRaises(ValueError):
                module.verify_ipa(path, 'dev', '109')


if __name__ == '__main__':
    unittest.main()
