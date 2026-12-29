import hashlib
import json
import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('upload_android_bundle', Path(__file__).with_name('upload-android-bundle.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class UploadAndroidBundleTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.aab = Path(self.temp.name) / 'source.aab'
        self.aab.write_bytes(b'fake bundle')
        self.events = []
        self.digest = hashlib.sha256(b'fake bundle').hexdigest()

    def upload(self, **overrides):
        options = dict(verify_metadata=self.verify_metadata, verify_signature=self.verify_signature,
                       claim=self.claim, send=self.send)
        options.update(overrides)
        return module.upload(self.aab, '109', 'dev', 'bundletool.jar', 'cert.pem', 'fingerprint', 'edit-1',
                             'play-token', 'a' * 40, 'run-1', 'gcs-token', self.temp.name, **options)

    def verify_metadata(self, path, environment, number, tool):
        self.assertEqual((path.read_bytes(), environment, number, tool), (b'fake bundle', 'dev', '109', 'bundletool.jar'))
        self.events.append('metadata')

    def verify_signature(self, path, cert, fingerprint):
        self.assertEqual((path.read_bytes(), cert, fingerprint), (b'fake bundle', 'cert.pem', 'fingerprint'))
        self.events.append('signature')

    def claim(self, number, environment, source_sha, run_id, digest, token, *, platform):
        self.assertEqual((number, environment, source_sha, run_id, digest, token, platform),
                         ('109', 'dev', 'a' * 40, 'run-1', self.digest, 'gcs-token', 'android'))
        self.events.append('claim')

    def send(self, edit, path, token):
        self.assertEqual((edit, path.read_bytes(), token), ('edit-1', b'fake bundle', 'play-token'))
        self.events.append('send')
        return {'versionCode': 109, 'sha256': self.digest}

    def test_verifies_and_uploads_exact_bundle_without_committing(self):
        result = self.upload()
        self.assertEqual(self.events, ['metadata', 'signature', 'claim', 'send'])
        self.assertEqual(result, {'versionCode': 109, 'sha256': self.digest, 'edit_id': 'edit-1', 'committed': False})
        self.assertEqual(list(Path(self.temp.name).glob('mobile-android-upload-*')), [])

    def test_rejects_mismatched_response_and_uncertain_upload(self):
        with self.assertRaisesRegex(ValueError, 'response does not match'):
            self.upload(send=lambda *_: {'versionCode': 109, 'sha256': 'wrong'})
        def fail(*_args):
            raise TimeoutError()
        with self.assertRaisesRegex(ValueError, 'uncertain'):
            self.upload(send=fail)

    def test_request_streams_file_from_confirmed_offset(self):
        class Response:
            status = 200
            def read(self, _limit):
                return b'{}'
            def getheaders(self):
                return []
        class Connection:
            def __init__(self, host, timeout):
                self.host, self.timeout, self.headers, self.body = host, timeout, {}, b''
            def putrequest(self, method, path):
                self.method, self.path = method, path
            def putheader(self, key, value):
                self.headers[key] = value
            def endheaders(self):
                pass
            def send(self, data):
                self.body += data
            def getresponse(self):
                return Response()
            def close(self):
                pass
        connections = []
        def factory(host, timeout):
            connection = Connection(host, timeout)
            connections.append(connection)
            return connection
        with patch.object(module.http.client, 'HTTPSConnection', side_effect=factory):
            module.play_request(module.HOST, '/session', 'PUT', {'Content-Length': '7'}, asset=self.aab, offset=4)
        self.assertEqual(connections[0].body, b' bundle')
        self.assertEqual(connections[0].method, 'PUT')

    def test_resumes_interrupted_upload_from_google_confirmed_offset(self):
        calls = []
        endpoint = '/upload/androidpublisher/v3/applications/com.example.app/edits/edit-1/bundles'
        def request(host, path, method, headers, *, asset=None, offset=0):
            calls.append((host, method, headers.get('Content-Range'), offset))
            if method == 'POST':
                return 200, {'location': 'https://androidpublisher.googleapis.com' + endpoint + '?uploadType=resumable&upload_id=abc'}, b''
            if len(calls) == 2:
                raise TimeoutError()
            if headers['Content-Range'].startswith('bytes */'):
                return 308, {'range': 'bytes=0-3'}, b''
            self.assertEqual(asset.read_bytes()[offset:], b' bundle')
            return 200, {}, json.dumps({'versionCode': 109, 'sha256': self.digest}).encode()
        result = module.send_bundle('edit-1', self.aab, 'token', request=request, sleep=lambda _: None)
        self.assertEqual(result['sha256'], self.digest)
        self.assertEqual(calls[2][2], 'bytes */11')
        self.assertEqual(calls[3][2], 'bytes 4-10/11')

    def test_recovers_completed_upload_from_status_after_lost_response(self):
        calls = []
        endpoint = '/upload/androidpublisher/v3/applications/com.example.app/edits/edit-1/bundles'
        def request(host, path, method, headers, *, asset=None, offset=0):
            calls.append((method, headers.get('Content-Range')))
            if method == 'POST':
                return 200, {'location': 'https://www.googleapis.com' + endpoint + '?upload_id=abc'}, b''
            if asset is not None:
                raise TimeoutError()
            return 201, {}, json.dumps({'versionCode': 109, 'sha256': self.digest}).encode()
        result = module.send_bundle('edit-1', self.aab, 'token', request=request, sleep=lambda _: None)
        self.assertEqual(result['versionCode'], 109)
        self.assertEqual(calls, [('POST', None), ('PUT', 'bytes 0-10/11'), ('PUT', 'bytes */11')])

    def test_expired_session_is_not_blindly_restarted(self):
        calls = []
        endpoint = '/upload/androidpublisher/v3/applications/com.example.app/edits/edit-1/bundles'
        def request(host, path, method, headers, *, asset=None, offset=0):
            calls.append(method)
            if method == 'POST':
                return 200, {'location': 'https://www.googleapis.com' + endpoint + '?upload_id=abc'}, b''
            return 410, {}, b''
        with self.assertRaisesRegex(ValueError, '410'):
            module.send_bundle('edit-1', self.aab, 'token', request=request, sleep=lambda _: None)
        self.assertEqual(calls, ['POST', 'PUT'])

    def test_rejects_untrusted_session_and_regressing_offset(self):
        def bad_session(*_args, **_kwargs):
            return 200, {'location': 'https://example.com/steal?upload_id=abc'}, b''
        with self.assertRaisesRegex(ValueError, 'session endpoint'):
            module.send_bundle('edit-1', self.aab, 'token', request=bad_session, sleep=lambda _: None)
        with self.assertRaisesRegex(ValueError, 'inconsistent'):
            module.acknowledged_offset({'range': 'bytes=0-1'}, 11, 4)

    def test_android_marker_uses_android_reservation_and_unique_prefix(self):
        expected = {'platform': 'android', 'environment': 'dev', 'sourceSha': 'a' * 40, 'runId': 'run-1'}
        urls = []
        def request(url, token, *, data=None):
            urls.append(url)
            if data is None:
                return expected
            return {'name': 'android-upload-attempts/109.json', 'generation': '1'}
        module.reservations.claim_upload('109', 'dev', 'a' * 40, 'run-1', self.digest, 'token',
                                         platform='android', request=request)
        self.assertIn('android%2F109.json', urls[0])
        self.assertIn('android-upload-attempts%2F109.json', urls[1])
        self.assertIn('ifGenerationMatch=0', urls[1])

    def test_does_not_claim_or_send_after_invalid_signature(self):
        def fail(*_args):
            raise ValueError('bad signature')
        with self.assertRaisesRegex(ValueError, 'bad signature'):
            self.upload(verify_signature=fail)
        self.assertEqual(self.events, ['metadata'])
