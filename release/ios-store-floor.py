#!/usr/bin/env python3
"""Read App build history from App Store Connect and print the next safe floor."""

import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
import mobile_config

API = 'https://api.appstoreconnect.apple.com'
BUNDLE_ID = mobile_config.APP_ID
MAX_BUILD = 2_100_000_000


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def get_json(url, token):
    """Fetch JSON without forwarding credentials through HTTP redirects."""
    request = urllib.request.Request(url, headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'})
    opener = urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise ValueError(f'App Store Connect request failed ({error.code})') from error


def pages(path, token, fetch=get_json):
    """Fetch every page from the expected API path, rejecting redirects and loops."""
    url = API + path
    expected_path = urllib.parse.urlsplit(url).path
    seen = set()
    while url:
        parsed = urllib.parse.urlsplit(url)
        if (parsed.scheme, parsed.netloc, parsed.path) != ('https', 'api.appstoreconnect.apple.com', expected_path):
            raise ValueError('Unexpected App Store Connect pagination URL')
        if parsed.fragment or url in seen or len(seen) >= 10000:
            raise ValueError('Invalid App Store Connect pagination')
        seen.add(url)
        page = fetch(url, token)
        if not isinstance(page, dict) or not isinstance(page.get('data'), list) or not isinstance(page.get('links'), dict):
            raise ValueError('Invalid App Store Connect response')
        yield from page['data']
        url = page['links'].get('next')
        if url is not None and (not isinstance(url, str) or not url):
            raise ValueError('Invalid App Store Connect next link')


def number_from_build(value):
    """Map current build versions and safely account for legacy values below 101."""
    if isinstance(value, str) and re.fullmatch(r'[1-9][0-9]*', value) and int(value) <= 100:
        # All future values in the 10<positive integer> scheme are at least 101.
        return 0
    if not isinstance(value, str) or not re.fullmatch(r'10[1-9][0-9]*', value):
        raise ValueError('Unexpected iOS build number format; inspect the store history')
    number = int(value[2:])
    if number > MAX_BUILD:
        raise ValueError('iOS build number exceeds the supported range')
    return number


def next_floor(token, fetch=get_json):
    """Use processed builds and build uploads, including pending processing."""
    if not token or re.search(r'[\r\n]', token):
        raise ValueError('Missing App Store Connect token')
    apps_path = f'/v1/apps?filter%5BbundleId%5D={mobile_config.APP_ID}&fields%5Bapps%5D=bundleId&limit=200'
    apps = list(pages(apps_path, token, fetch))
    if len(apps) != 1 or apps[0].get('attributes', {}).get('bundleId') != BUNDLE_ID:
        raise ValueError('Expected exactly one App app in App Store Connect')
    app_id = apps[0].get('id')
    if not isinstance(app_id, str) or not re.fullmatch(r'[A-Za-z0-9-]+', app_id):
        raise ValueError('Invalid App Store Connect app ID')

    builds = pages(f'/v1/apps/{app_id}/builds?fields%5Bbuilds%5D=version&limit=200', token, fetch)
    uploads = pages(f'/v1/apps/{app_id}/buildUploads?fields%5BbuildUploads%5D=cfBundleVersion&limit=200', token, fetch)
    numbers = []
    for build in builds:
        numbers.append(number_from_build(build.get('attributes', {}).get('version')))
    for upload in uploads:
        numbers.append(number_from_build(upload.get('attributes', {}).get('cfBundleVersion')))
    if not numbers or max(numbers) >= MAX_BUILD:
        raise ValueError('No verified next iOS build number is available')
    return max(numbers) + 1


if __name__ == '__main__':
    print(next_floor(os.environ.get('MOBILE_ASC_TOKEN')))
