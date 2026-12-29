import importlib.util
import json
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('verify_android_aab', Path(__file__).with_name('verify-android-aab.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class VerifyAabTest(unittest.TestCase):
    def create_aab(self, root, url, *, app_id=module.APP_ID):
        path = Path(root) / 'App.aab'
        with zipfile.ZipFile(path, 'w') as archive:
            archive.writestr('base/assets/capacitor.config.json', json.dumps({'appId': app_id, 'server': {'url': url}}))
        return path

    def outputs(self, *, code='109', firebase=module.FIREBASE_APP_ID, project='example-project',
                icon=' density: 160 - [FILE] res/drawable/ic_notify.png\n'):
        manifest = (
            '<manifest xmlns:android="http://schemas.android.com/apk/res/android" '
            f'package="com.example.app" android:versionCode="{code}" android:versionName="1.0.{code}"/>'
        )
        return [manifest, f' (default) - [STR] "{firebase}"\n', f' (default) - [STR] "{project}"\n', icon]

    def test_bundletool_does_not_inherit_release_tokens(self):
        def run(command, **kwargs):
            for name in ('MOBILE_PLAY_ACCESS_TOKEN', 'MOBILE_GCS_ACCESS_TOKEN', 'MOBILE_RELEASE_ACCESS_TOKEN',
                         'INFISICAL_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL'):
                self.assertNotIn(name, kwargs['env'])
            return subprocess.CompletedProcess(command, 0, stdout='ok')
        secrets = {'MOBILE_PLAY_ACCESS_TOKEN': 'play', 'MOBILE_GCS_ACCESS_TOKEN': 'gcs', 'MOBILE_RELEASE_ACCESS_TOKEN': 'release',
                   'INFISICAL_TOKEN': 'infisical', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN': 'oidc', 'ACTIONS_ID_TOKEN_REQUEST_URL': 'url'}
        with patch.dict(module.os.environ, secrets), patch.object(module.subprocess, 'run', side_effect=run):
            self.assertEqual(module.bundletool('java', 'tool.jar', 'app.aab', 'manifest'), 'ok')

    def test_accepts_matching_dev_and_ua(self):
        for environment, url in module.URLS.items():
            with self.subTest(environment=environment), tempfile.TemporaryDirectory() as root:
                with patch.object(module, 'bundletool', side_effect=self.outputs()):
                    module.verify_aab(self.create_aab(root, url), environment, '109', 'bundletool.jar')

    def test_rejects_mismatched_metadata(self):
        cases = [
            (module.URLS['ua'], {}, '109'),
            (module.URLS['dev'], {'firebase': 'other'}, '109'),
            (module.URLS['dev'], {'project': 'other-project'}, '109'),
            (module.URLS['dev'], {'code': '108'}, '109'),
            (module.URLS['dev'], {}, '0109'),
            (module.URLS['dev'], {}, '2100000001'),
        ]
        for url, overrides, number in cases:
            with self.subTest(url=url, overrides=overrides, number=number), tempfile.TemporaryDirectory() as root:
                with patch.object(module, 'bundletool', side_effect=self.outputs(**overrides)):
                    with self.assertRaises(ValueError):
                        module.verify_aab(self.create_aab(root, url), 'dev', number, 'bundletool.jar')

    def test_rejects_shrunk_runtime_resource(self):
        for icon in ('', "Package 'com.example.app':\n"):
            with self.subTest(icon=icon), tempfile.TemporaryDirectory() as root:
                with patch.object(module, 'bundletool', side_effect=self.outputs(icon=icon)):
                    with self.assertRaisesRegex(ValueError, 'drawable/ic_notify'):
                        module.verify_aab(self.create_aab(root, module.URLS['dev']), 'dev', '109', 'bundletool.jar')

    def test_bundled_build_requires_matching_assets(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'App.aab'
            with zipfile.ZipFile(path, 'w') as archive:
                archive.writestr('base/assets/capacitor.config.json', json.dumps({'appId': module.APP_ID, 'server': {'url': ''}}))
                archive.writestr('base/assets/public/index.html', '<html/>')
                archive.writestr('base/assets/public/main.js', 'aiml.live')
            web = {'mode': 'bundled', 'environmentMarkers': {'dev': 'aiml.live', 'ua': 'abie.app'}}
            with patch.object(module.mobile_config, 'WEB', web), patch.object(module, 'bundletool', side_effect=self.outputs()):
                module.verify_aab(path, 'dev', '109', 'bundletool.jar')
            with patch.object(module.mobile_config, 'WEB', web), patch.object(module, 'bundletool', side_effect=self.outputs()):
                with self.assertRaisesRegex(ValueError, 'environment marker'):
                    module.verify_aab(path, 'ua', '109', 'bundletool.jar')

    def test_rejects_resource_variants(self):
        for output in ('', ' (en) - [STR] "x"\n', ' (default) - [STR] "x"\n (en) - [STR] "x"\n'):
            with self.subTest(output=output), self.assertRaises(ValueError):
                module.resource_value(output)

    def test_rejects_duplicate_capacitor_configuration(self):
        with tempfile.TemporaryDirectory() as root:
            path = self.create_aab(root, module.URLS['dev'])
            with zipfile.ZipFile(path, 'a') as archive, self.assertWarns(UserWarning):
                archive.writestr('base/assets/capacitor.config.json', '{}')
            with patch.object(module, 'bundletool', side_effect=self.outputs()), self.assertRaises(ValueError):
                module.verify_aab(path, 'dev', '109', 'bundletool.jar')


if __name__ == '__main__':
    unittest.main()
