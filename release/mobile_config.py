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
RESERVATIONS_BUCKET = _data['buckets']['reservations']
PLAY_LOCK_BUCKET = _data['buckets']['playLocks']
IOS_LOCK_BUCKET = _data['buckets']['iosLocks']
FIREBASE_ANDROID_APP_ID = _data['firebase']['androidAppId']
FIREBASE_IOS_APP_ID = _data['firebase']['iosAppId']
TEAM_ID = _data['apple']['teamId']
CERT_SHA256 = _data['apple']['certificateSha256']
CERT_SHA1 = _data['apple']['certificateSha1']
IOS_SCHEME = _data['apple']['scheme']
TESTFLIGHT_GROUP = _data['apple']['testflightGroup']
# Одноразові винятки конкретного застосунку в Google Play; зазвичай порожні.
PLAY_LEGACY_CODES = _data.get('play', {}).get('legacyCodes', {})
PLAY_REPLACEABLE_DRAFTS = _data.get('play', {}).get('replaceableDrafts', {})
