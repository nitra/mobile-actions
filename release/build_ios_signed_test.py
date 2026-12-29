import base64
import importlib.util
import plistlib
import shlex
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('build_ios', Path(__file__).with_name('build-ios-signed.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class BuildIosSignedTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.home = self.root / 'home'
        self.home.mkdir()
        self.uuid = '12345678-1234-1234-1234-123456789ABC'
        self.profile = self.home / 'Library/Developer/Xcode/UserData/Provisioning Profiles' / f'{self.uuid}.mobileprovision'
        self.values = {module.inputs.NAMES[0]: base64.b64encode(b'p12').decode(),
                       module.inputs.NAMES[1]: 'abcdefgh1234',
                       module.inputs.NAMES[2]: base64.b64encode(b'profile').decode()}
        self.commands = []
        self.search_list = ['/Users/runner/Library/Keychains/login.keychain-db']
        self.project = self.root / 'project.pbxproj'
        self.project.write_bytes(b'original-project')
        self.parsed_project = {'objects': {
            'target': {'isa': 'PBXNativeTarget', 'name': 'App', 'buildConfigurationList': 'list'},
            'list': {'buildConfigurations': ['ua']},
            'ua': {'name': 'ua', 'buildSettings': {'PRODUCT_BUNDLE_IDENTIFIER': 'com.example.app'}},
            'package': {'isa': 'PBXNativeTarget', 'name': 'Package', 'buildSettings': {}}
        }}

    def test_selects_configuration_independently_of_scheme(self):
        project = {'objects': {
            'target': {'isa': 'PBXNativeTarget', 'name': 'App', 'buildConfigurationList': 'list'},
            'list': {'buildConfigurations': ['release', 'debug']},
            'release': {'name': 'Release', 'buildSettings': {'PRODUCT_BUNDLE_IDENTIFIER': 'com.example.app'}},
            'debug': {'name': 'Debug', 'buildSettings': {'PRODUCT_BUNDLE_IDENTIFIER': 'cloud.example.app'}},
        }}
        with patch.object(module.mobile_config, 'IOS_SCHEME', 'App'), patch.object(module.mobile_config, 'IOS_CONFIGURATION', 'Release'):
            module.configure_app_signing(project, self.uuid)
        self.assertEqual(project['objects']['release']['buildSettings']['PROVISIONING_PROFILE_SPECIFIER'], self.uuid)
        self.assertNotIn('PROVISIONING_PROFILE_SPECIFIER', project['objects']['debug']['buildSettings'])

    def tearDown(self):
        self.temp.cleanup()

    def runner(self, args, **kwargs):
        self.commands.append((args, kwargs))
        self.assertNotIn('INFISICAL_TOKEN', kwargs.get('env', {}))
        self.assertNotIn('abcdefgh1234', ' '.join(args))
        if args[0] == '/usr/bin/security':
            command = shlex.split(kwargs['input'].decode())
            if command[:3] == ['list-keychains', '-d', 'user']:
                if '-s' in command:
                    self.search_list = command[command.index('-s') + 1:]
                output = '\n'.join(shlex.quote(path) for path in self.search_list).encode()
                return subprocess.CompletedProcess(args, 0, stdout=output, stderr=b'')
            if command[:3] == ['find-identity', '-v', '-p']:
                return subprocess.CompletedProcess(args, 0,
                                                   stdout=b'1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Example"',
                                                   stderr=b'')
        if args[0] == '/usr/bin/plutil':
            return subprocess.CompletedProcess(args, 0, stdout=plistlib.dumps(self.parsed_project), stderr=b'')
        if args[0] == 'xcodebuild' and 'archive' in args:
            data = plistlib.loads(self.project.read_bytes())
            self.assertEqual(data['objects']['ua']['buildSettings']['PROVISIONING_PROFILE_SPECIFIER'], self.uuid)
            self.assertEqual(data['objects']['package']['buildSettings'], {})
            self.assertFalse(any(arg.startswith('PROVISIONING_PROFILE_SPECIFIER=') for arg in args))
        if args[0] == 'xcodebuild' and '-exportArchive' in args:
            target = Path(args[args.index('-exportPath') + 1])
            target.mkdir()
            (target / 'App.ipa').write_bytes(b'verified-ipa')
        return subprocess.CompletedProcess(args, 0, stdout=b'', stderr=b'')

    def test_build_verifies_before_output_and_removes_profile_and_keychain(self):
        with patch.object(module.inputs, 'check_inputs', return_value=self.uuid), \
             patch.object(module.metadata, 'verify_ipa') as metadata, \
             patch.object(module.signature, 'verify_signature') as signature, \
             patch.dict('os.environ', {'INFISICAL_TOKEN': 'not-for-child'}):
            output = module.build(self.values, 'dev', '109', str(self.root), str(self.home), run=self.runner,
                                  project_file=self.project)
        self.assertEqual(Path(output).read_bytes(), b'verified-ipa')
        self.assertEqual(Path(output).stat().st_mode & 0o777, 0o600)
        self.assertFalse(self.profile.exists())
        self.assertEqual(self.search_list, ['/Users/runner/Library/Keychains/login.keychain-db'])
        self.assertEqual(self.project.read_bytes(), b'original-project')
        self.assertFalse(list(self.root.glob('mobile-ios-build-*')))
        self.assertEqual(metadata.call_count, 1)
        self.assertEqual(signature.call_count, 1)
        scripts = [kw['input'].decode() for args, kw in self.commands if args[0] == '/usr/bin/security']
        settings = next(index for index, line in enumerate(scripts) if line.startswith(
            'set-keychain-settings -l -u -t 7200 '))
        unlock = next(index for index, line in enumerate(scripts) if line.startswith('unlock-keychain '))
        self.assertLess(settings, unlock)
        self.assertTrue(any(line.startswith('delete-keychain ') for line in scripts))

    def test_failed_archive_cleans_up_without_publishing_artifact(self):
        def fail(args, **kwargs):
            if args[0] == 'xcodebuild':
                raise subprocess.CalledProcessError(1, args)
            return self.runner(args, **kwargs)
        with patch.object(module.inputs, 'check_inputs', return_value=self.uuid):
            with self.assertRaisesRegex(ValueError, 'xcodebuild'):
                module.build(self.values, 'ua', '109', str(self.root), str(self.home), run=fail,
                             project_file=self.project)
        self.assertFalse(self.profile.exists())
        self.assertEqual(self.search_list, ['/Users/runner/Library/Keychains/login.keychain-db'])
        self.assertEqual(self.project.read_bytes(), b'original-project')
        self.assertFalse((self.root / 'App.ipa').exists())
        self.assertTrue(any(kw['input'].startswith(b'delete-keychain ') for args, kw in self.commands
                            if args[0] == '/usr/bin/security'))

    def test_existing_profile_is_never_overwritten_or_removed(self):
        self.profile.parent.mkdir(parents=True)
        self.profile.write_bytes(b'other')
        with patch.object(module.inputs, 'check_inputs', return_value=self.uuid):
            with self.assertRaises(FileExistsError):
                module.build(self.values, 'ua', '109', str(self.root), str(self.home), run=self.runner,
                             project_file=self.project)
        self.assertEqual(self.profile.read_bytes(), b'other')

    def test_concurrent_search_list_change_is_not_overwritten(self):
        def concurrent(args, **kwargs):
            result = self.runner(args, **kwargs)
            if args[0] == 'xcodebuild' and 'archive' in args:
                self.search_list.append('/other/keychain')
            return result
        with patch.object(module.inputs, 'check_inputs', return_value=self.uuid), \
             patch.object(module.metadata, 'verify_ipa'), patch.object(module.signature, 'verify_signature'):
            with self.assertRaisesRegex(ValueError, 'changed concurrently'):
                module.build(self.values, 'ua', '109', str(self.root), str(self.home), run=concurrent,
                             project_file=self.project)
        self.assertIn('/other/keychain', self.search_list)
        self.assertFalse(self.profile.exists())
        self.assertFalse((self.root / 'App.ipa').exists())

    def test_keychain_cleanup_failure_does_not_publish_ipa(self):
        def fail_cleanup(args, **kwargs):
            if args[0] == '/usr/bin/security' and kwargs['input'].startswith(b'delete-keychain '):
                raise subprocess.CalledProcessError(1, args)
            return self.runner(args, **kwargs)
        with patch.object(module.inputs, 'check_inputs', return_value=self.uuid), \
             patch.object(module.metadata, 'verify_ipa'), patch.object(module.signature, 'verify_signature'):
            with self.assertRaisesRegex(ValueError, 'security'):
                module.build(self.values, 'ua', '109', str(self.root), str(self.home), run=fail_cleanup,
                             project_file=self.project)
        self.assertFalse(self.profile.exists())
        self.assertFalse((self.root / 'App.ipa').exists())

    def test_existing_output_is_not_overwritten(self):
        output = self.root / 'App.ipa'
        output.write_bytes(b'other')
        with patch.object(module.inputs, 'check_inputs', return_value=self.uuid):
            with self.assertRaisesRegex(ValueError, 'already exists'):
                module.build(self.values, 'ua', '109', str(self.root), str(self.home), run=self.runner,
                             project_file=self.project)
        self.assertEqual(output.read_bytes(), b'other')


if __name__ == '__main__':
    unittest.main()
