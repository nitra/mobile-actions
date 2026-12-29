import io
import unittest
import zipfile
from unittest.mock import patch
import mobile_config
from verify_bundled_web import verify_bundled


class BundledWebTest(unittest.TestCase):
    def archive(self, *, index=b'<html></html>', script=b'const host="aiml.live"'):
        data = io.BytesIO()
        with zipfile.ZipFile(data, 'w') as archive:
            archive.writestr('public/index.html', index)
            archive.writestr('public/assets/main.js', script)
        data.seek(0)
        return zipfile.ZipFile(data)

    def test_requires_matching_web_assets_and_no_remote_server(self):
        web = {'mode': 'bundled', 'environmentMarkers': {'dev': 'aiml.live', 'ua': 'abie.app'}}
        with patch.object(mobile_config, 'WEB', web), self.archive() as archive:
            verify_bundled(archive, 'public/', {'server': {'url': ''}}, 'dev')
            with self.assertRaisesRegex(ValueError, 'environment marker'):
                verify_bundled(archive, 'public/', {}, 'ua')
            with self.assertRaisesRegex(ValueError, 'remote server'):
                verify_bundled(archive, 'public/', {'server': {'url': 'https://other.example'}}, 'dev')
        with patch.object(mobile_config, 'WEB', web), self.archive(index=b'') as archive:
            with self.assertRaisesRegex(ValueError, 'index'):
                verify_bundled(archive, 'public/', {}, 'dev')
