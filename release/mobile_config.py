"""Project settings of the calling repository (MOBILE_CONFIG, default .forgejo/mobile.json)."""

import json
import os
from pathlib import Path

PATH = Path(os.environ.get('MOBILE_CONFIG') or '.forgejo/mobile.json')
_data = json.loads(PATH.read_text(encoding='utf-8'))

APP_ID = _data['appId']
APP_DIR = _data['appDir']
SERVER_URLS = _data['serverUrls']
GCP_PROJECT = _data['gcpProject']
RELEASE_NOTES = _data['releaseNotes']
if 'sharedStorage' not in _data:
    RESERVATIONS_BUCKET = _data['buckets']['reservations']
    PLAY_LOCK_BUCKET = _data['buckets']['playLocks']
    IOS_LOCK_BUCKET = _data['buckets']['iosLocks']
FIREBASE_ANDROID_APP_ID = _data['firebase']['androidAppId']
FIREBASE_IOS_APP_ID = _data['firebase']['iosAppId']
TEAM_ID = _data['apple']['teamId']
CERT_SHA256 = _data['apple']['certificateSha256']
CERT_SHA1 = _data['apple']['certificateSha1']
IOS_SCHEME = _data['apple']['scheme']
IOS_CONFIGURATION = _data['apple'].get('configuration', IOS_SCHEME)
WEB = _data.get('web', {'mode': 'hosted'})
if WEB.get('mode') not in ('hosted', 'bundled'):
    raise ValueError('Invalid web mode')
ANDROID_RUNTIME_RESOURCES = _data.get('androidRuntimeResources', ['drawable/ic_notify'])
TESTFLIGHT_GROUP = _data['apple']['testflightGroup']
# Одноразові винятки конкретного застосунку в Google Play; зазвичай порожні.
PLAY_LEGACY_CODES = _data.get('play', {}).get('legacyCodes', {})
PLAY_REPLACEABLE_DRAFTS = _data.get('play', {}).get('replaceableDrafts', {})

# Legacy bucket layouts remain unchanged unless an application selects shared storage.
SHARED = _data.get('sharedStorage')
if 'sharedStorage' in _data:
    import re
    if (not isinstance(SHARED, dict) or set(SHARED) != {'bucket', 'app'}
            or not isinstance(SHARED['app'], str) or not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}', SHARED['app'])
            or not isinstance(SHARED['bucket'], str) or not re.fullmatch(r'[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]', SHARED['bucket'])):
        raise ValueError('Invalid shared storage configuration')
    RESERVATIONS_BUCKET = PLAY_LOCK_BUCKET = IOS_LOCK_BUCKET = SHARED['bucket']

def record_name(name):
    """Map a logical record name to its app and platform scoped GCS path."""
    if SHARED is None:
        return name
    import re
    match = re.fullmatch(r'(android|ios)(?:-([a-z-]+))?/(.+)', name)
    if not match or '..' in name or name.startswith('/'):
        raise ValueError('Invalid mobile record name')
    platform, kind, tail = match.groups()
    return f'apps/{SHARED["app"]}/{platform}/records/{kind or "reservations"}/{tail}'

def lock_name(platform):
    if platform not in ('android', 'ios'):
        raise ValueError('Invalid lock platform')
    return f'apps/{SHARED["app"]}/{platform}/locks/{APP_ID}.json' if SHARED else f'{APP_ID}.json'
