"""Validate that a release contains the expected bundled web application."""
import mobile_config


def verify_bundled(archive, prefix, capacitor, environment):
    server = capacitor.get('server', {})
    if not isinstance(server, dict) or server.get('url'):
        raise ValueError('Bundled application must not load a remote server URL')
    markers = mobile_config.WEB.get('environmentMarkers', {})
    marker = markers.get(environment)
    if not isinstance(marker, str) or not marker or len(marker) > 256:
        raise ValueError('Missing bundled environment marker')
    names = archive.namelist()
    index = prefix + 'index.html'
    if names.count(index) != 1 or not archive.read(index).strip():
        raise ValueError('Bundled application index is missing or empty')
    scripts = [item for item in archive.infolist() if item.filename.startswith(prefix) and item.filename.endswith('.js')]
    if not scripts or any(item.file_size > 50_000_000 for item in scripts):
        raise ValueError('Bundled JavaScript is missing or too large')
    if not any(marker.encode() in archive.read(item) for item in scripts):
        raise ValueError('Bundled JavaScript does not contain expected environment marker')
