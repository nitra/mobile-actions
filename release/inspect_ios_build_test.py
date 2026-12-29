import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location('inspect_ios_build', Path(__file__).with_name('inspect-ios-build.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def listing(data):
    return {'data': data, 'links': {'next': None}}


class InspectIosBuildTest(unittest.TestCase):
    def setUp(self):
        self.routes = {
            '/v1/apps?': listing([{'id': 'app-1', 'attributes': {'bundleId': 'com.example.app'}}]),
            '/v1/apps/app-1/builds?': listing([{'id': 'build-1', 'attributes': {'version': '10109', 'processingState': 'VALID', 'expired': False}}]),
            '/v1/apps/app-1/betaGroups?': listing([{'id': 'group-1', 'attributes': {'name': 'Example Internal', 'isInternalGroup': True}}]),
            '/v1/betaGroups/group-1/builds?': listing([{'id': 'build-1', 'attributes': {'version': '10109'}}]),
            '/v1/builds/build-1/buildBetaDetail?': {'data': {'attributes': {'internalBuildState': 'IN_BETA_TESTING'}}},
            '/v1/builds/build-1/appStoreVersion?': {'data': {'id': 'version-1', 'attributes': {'versionString': '1.0.109', 'appVersionState': 'READY_FOR_DISTRIBUTION', 'releaseType': 'AFTER_APPROVAL', 'downloadable': True}}},
        }

    def fetch(self, url, token):
        self.assertEqual(token, 'test-token')
        path = url.removeprefix(module.api.API)
        for prefix, result in self.routes.items():
            if path.startswith(prefix):
                return result
        raise AssertionError(f'Unexpected URL {path}')

    def test_internal_requires_exact_build_group_and_beta_state(self):
        result = module.inspect('10109', 'dev', 'test-token', self.fetch)
        self.assertTrue(result['available_to_group'])
        self.routes['/v1/betaGroups/group-1/builds?'] = listing([])
        self.assertFalse(module.inspect('10109', 'dev', 'test-token', self.fetch)['available_to_group'])
        self.routes['/v1/betaGroups/group-1/builds?'] = listing([{'id': 'build-1'}])
        self.routes['/v1/builds/build-1/buildBetaDetail?']['data']['attributes']['internalBuildState'] = 'PROCESSING'
        self.assertFalse(module.inspect('10109', 'dev', 'test-token', self.fetch)['available_to_group'])

    def test_store_state_does_not_claim_device_availability(self):
        result = module.inspect('10109', 'ua', 'test-token', self.fetch)
        self.assertEqual(result['app_store_version']['appVersionState'], 'READY_FOR_DISTRIBUTION')
        self.assertFalse(result['device_availability_verified'])
        self.routes['/v1/builds/build-1/appStoreVersion?']['data']['attributes']['versionString'] = '1.0.108'
        with self.assertRaises(ValueError):
            module.inspect('10109', 'ua', 'test-token', self.fetch)

    def test_fails_closed_for_wrong_identity_duplicate_build_or_external_group(self):
        with self.assertRaises(ValueError):
            module.inspect('999', 'dev', 'test-token', self.fetch)
        self.routes['/v1/apps/app-1/betaGroups?']['data'][0]['attributes']['isInternalGroup'] = False
        with self.assertRaises(ValueError):
            module.inspect('10109', 'dev', 'test-token', self.fetch)
        self.routes['/v1/apps/app-1/builds?']['data'].append(self.routes['/v1/apps/app-1/builds?']['data'][0])
        with self.assertRaises(ValueError):
            module.inspect('10109', 'ua', 'test-token', self.fetch)
