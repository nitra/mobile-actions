#!/usr/bin/env python3
"""Build and verify a App IPA with a short-lived macOS signing keychain."""

import base64
import importlib.util
import os
import plistlib
import re
import secrets
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path
import mobile_config


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


inputs = load('ios_inputs', 'verify-ios-signing-inputs.py')
metadata = load('ios_metadata', 'verify-ios-ipa.py')
signature = load('ios_signature', 'verify-ios-signature.py')


def configure_app_signing(project, uuid):
    """Set manual signing only on the app's ua app target, never on package targets."""
    objects = project['objects']
    targets = [obj for obj in objects.values() if obj.get('isa') == 'PBXNativeTarget' and obj.get('name') == 'App']
    if len(targets) != 1:
        raise ValueError('Expected exactly one App target')
    config_list = objects[targets[0]['buildConfigurationList']]['buildConfigurations']
    configs = [objects[key] for key in config_list if objects[key].get('name') == mobile_config.IOS_CONFIGURATION]
    if len(configs) != 1 or configs[0]['buildSettings'].get('PRODUCT_BUNDLE_IDENTIFIER') != mobile_config.APP_ID:
        raise ValueError('Expected one App signing target configuration')
    configs[0]['buildSettings'].update({'CODE_SIGN_STYLE': 'Manual', 'CODE_SIGN_IDENTITY': 'iPhone Distribution',
                                        'DEVELOPMENT_TEAM': mobile_config.TEAM_ID, 'PROVISIONING_PROFILE_SPECIFIER': uuid})
    return project


def build(values, environment, number, temp_root, home, *, run=subprocess.run,
          project_file=Path(mobile_config.APP_DIR, 'ios/App/App.xcodeproj/project.pbxproj')):
    """Use a disposable keychain and install only the verified App profile."""
    if (environment not in ('dev', 'ua') or not isinstance(number, str)
            or not re.fullmatch(r'[1-9][0-9]*', number) or not temp_root or not home
            or not Path(temp_root).is_dir() or not Path(home).is_dir()):
        raise ValueError('Invalid iOS build inputs')
    password = values.get(inputs.NAMES[1]) if isinstance(values, dict) else None
    if not isinstance(password, str) or not re.fullmatch(r'[A-Za-z0-9+/=]{8,128}', password):
        raise ValueError('Unsupported P12 password format')
    uuid = inputs.check_inputs(values)
    profile = base64.b64decode(values[inputs.NAMES[2]], validate=True)
    bundle = base64.b64decode(values[inputs.NAMES[0]], validate=True)
    env = {key: os.environ[key] for key in ('PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'DEVELOPER_DIR', 'LANG')
           if key in os.environ}
    env.update({'CI_BUILD_NUMBER': number, 'MOBILE_ENV': environment})

    def command(args, *, data=None, capture=True, timeout=60):
        try:
            return run(args, input=data, env=env, capture_output=capture, check=True, timeout=timeout)
        except (OSError, subprocess.SubprocessError) as error:
            raise ValueError(f'iOS signing command failed: {Path(args[0]).name}') from error

    def security(*args):
        # Feed security commands over stdin; P12 and keychain passwords never enter argv.
        text = ' '.join(shlex.quote(str(arg)) for arg in args) + '\n'
        result = command(['/usr/bin/security', '-i'], data=text.encode())
        if b'error:' in result.stderr.lower():
            raise ValueError('Temporary keychain operation failed')
        return result.stdout

    output = Path(temp_root) / 'App.ipa'
    if output.exists():
        raise ValueError('App IPA output already exists')
    profile_dir = Path(home) / 'Library/Developer/Xcode/UserData/Provisioning Profiles'
    profile_dir.mkdir(parents=True, exist_ok=True)
    profile_path = profile_dir / f'{uuid}.mobileprovision'
    with tempfile.TemporaryDirectory(prefix='mobile-ios-build-', dir=temp_root) as directory:
        root = Path(directory)
        p12, chain = root / 'identity.p12', root / 'signing.keychain-db'
        p12.write_bytes(bundle)
        p12.chmod(0o600)
        keychain_password = secrets.token_hex(24)
        profile_installed = False
        chain_created = False
        original_project = None
        original_search = None
        expected_search = None
        try:
            fd = os.open(profile_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            profile_installed = True
            with os.fdopen(fd, 'wb') as file:
                file.write(profile)
            original_search = shlex.split(security('list-keychains', '-d', 'user').decode())
            if str(chain) in original_search:
                raise ValueError('Temporary keychain already in search list')
            expected_search = [str(chain), *original_search]
            security('create-keychain', '-p', keychain_password, chain)
            chain_created = True
            # A cold archive can outlast the default five-minute keychain timeout.
            security('set-keychain-settings', '-l', '-u', '-t', '7200', chain)
            security('unlock-keychain', '-p', keychain_password, chain)
            security('import', p12, '-k', chain, '-f', 'pkcs12', '-P', password, '-x', '-T', '/usr/bin/codesign')
            security('set-key-partition-list', '-S', 'apple-tool:,apple:', '-k', keychain_password, chain)
            security('list-keychains', '-d', 'user', '-s', *expected_search)
            identities = security('find-identity', '-v', '-p', 'codesigning', chain).decode()
            if not re.search(rf'\b{mobile_config.CERT_SHA1}\b', identities, re.IGNORECASE):
                raise ValueError('App certificate is not a valid code-signing identity on the runner')
            archive, exported = root / 'App.xcarchive', root / 'export'
            options = root / 'export.plist'
            options.write_bytes(plistlib.dumps({'method': 'app-store-connect', 'signingStyle': 'manual',
                                               'teamID': mobile_config.TEAM_ID, 'signingCertificate': 'iPhone Distribution',
                                               'provisioningProfiles': {mobile_config.APP_ID: uuid},
                                               'manageAppVersionAndBuildNumber': False}))
            original_project = project_file.read_bytes()
            converted = command(['/usr/bin/plutil', '-convert', 'xml1', '-o', '-', str(project_file)])
            project = configure_app_signing(plistlib.loads(converted.stdout), uuid)
            project_file.write_bytes(plistlib.dumps(project, sort_keys=False))
            command(['xcodebuild', '-project', f'{mobile_config.APP_DIR}/ios/App/App.xcodeproj', '-scheme', mobile_config.IOS_SCHEME,
                     '-configuration', mobile_config.IOS_CONFIGURATION, '-destination', 'generic/platform=iOS', '-archivePath', str(archive),
                     'archive'],
                    capture=False, timeout=3600)
            command(['xcodebuild', '-exportArchive', '-archivePath', str(archive), '-exportPath', str(exported),
                     '-exportOptionsPlist', str(options)], capture=False, timeout=1800)
            candidates = list(exported.glob('*.ipa'))
            if len(candidates) != 1 or candidates[0].is_symlink():
                raise ValueError('Expected exactly one exported IPA')
            metadata.verify_ipa(candidates[0], environment, number)
            signature.verify_signature(candidates[0], inputs.FINGERPRINT,
                                       run=lambda args, **kwargs: run(args, env=env, **kwargs))
        finally:
            try:
                if original_project is not None:
                    project_file.write_bytes(original_project)
            finally:
                try:
                    if expected_search is not None:
                        current_search = shlex.split(security('list-keychains', '-d', 'user').decode())
                        if [item for item in current_search if item != str(chain)] == original_search:
                            security('list-keychains', '-d', 'user', '-s', *original_search)
                        elif current_search != original_search:
                            raise ValueError('Keychain search list changed concurrently; reconcile runner')
                finally:
                    try:
                        if chain_created or chain.exists():
                            security('delete-keychain', chain)
                    finally:
                        if profile_installed:
                            profile_path.unlink(missing_ok=True)
        output_created = False
        try:
            fd = os.open(output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            output_created = True
            with open(candidates[0], 'rb') as src, os.fdopen(fd, 'wb') as dst:
                for block in iter(lambda: src.read(1024 * 1024), b''):
                    dst.write(block)
        except BaseException:
            if output_created:
                output.unlink(missing_ok=True)
            raise
    return str(output)


def main():
    result = build(inputs.load_inputs(os.environ), os.environ.get('MOBILE_ENV'), os.environ.get('CI_BUILD_NUMBER'),
                   os.environ.get('RUNNER_TEMP'), os.environ.get('HOME'))
    print(f'Verified App IPA: {result}')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError) as error:
        print(f'App iOS build failed: {error}', file=sys.stderr)
        raise SystemExit(1) from None
