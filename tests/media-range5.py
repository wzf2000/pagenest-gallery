#!/usr/bin/env python3
"""Single-byte intervals after media ACL, using synthetic local and OSS objects."""
from __future__ import annotations

import contextlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase5'
SCENARIOS = []


def req(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data, returned


@contextlib.contextmanager
def environment(values):
    previous = {name: os.environ.get(name) for name in values}
    os.environ.update(values)
    try:
        yield
    finally:
        for name, value in previous.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


def partial(client, path, data, header, start, end):
    body, headers = req(client, 'GET', path, expected=206, headers={'Range': header})
    assert body == data[start:end + 1]
    assert headers['Content-Range'] == f'bytes {start}-{end}/{len(data)}'
    assert headers['Accept-Ranges'] == 'bytes'
    assert int(headers['Content-Length']) == end - start + 1
    return headers


def main():
    image = h.png()
    size = len(image)
    with h.server() as (base, _):
        alice = h.Client(base)
        h.register(alice, 'range_alice')
        guest = h.Client(base)
        guest.session()
        uploaded, _ = h.successful_upload(alice, image)
        path = '/media/' + uploaded['id'] + '/original'
        body, headers = req(guest, 'GET', path)
        assert body == image and headers['Accept-Ranges'] == 'bytes' and 'Content-Range' not in headers
        assert headers.get_content_type() == 'image/png'
        partial(guest, path, image, 'bytes=5-17', 5, 17)
        partial(guest, path, image, 'bytes=17-', 17, size - 1)
        partial(guest, path, image, 'bytes=-9', size - 9, size - 1)
        partial(guest, path, image, 'bytes=0000-0000', 0, 0)
        partial(guest, path, image, 'bytes=3-99999999999999999999999999999999', 3, size - 1)
        partial(guest, path, image, 'bytes=-' + '9' * 120, 0, size - 1)
        headers = partial(guest, path + '?download=1', image, 'bytes=0-7', 0, 7)
        assert headers['Content-Disposition'] == 'attachment; filename="' + uploaded['id'] + '.png"'
        SCENARIOS.append('full media remains unchanged; bounded, open-ended and suffix ranges return exact bytes and preserve MIME/download headers')

        for value in ['bytes=abc', 'bytes=2-1', f'bytes={size}-', 'bytes=-0', 'bytes=0-1,4-5', 'items=0-1', 'bytes=' + '9' * 120 + '-']:
            body, headers = req(guest, 'GET', path, expected=416, headers={'Range': value})
            assert body == b'' and headers['Content-Range'] == f'bytes */{size}'
            assert headers['Content-Length'] == '0' and headers['Accept-Ranges'] == 'bytes'
        body, headers = req(guest, 'HEAD', path, headers={'Range': 'bytes=0-7'})
        assert body == b'' and int(headers['Content-Length']) == size and 'Content-Range' not in headers
        body, headers = req(guest, 'GET', path, headers={'Range': 'bytes=0-7', 'If-Range': '"unknown-validator"'})
        assert body == image and int(headers['Content-Length']) == size and 'Content-Range' not in headers
        SCENARIOS.append('malformed/multiple/unsatisfiable ranges return empty 416; HEAD and unconfirmed If-Range use the complete 200 representation')

        private, _ = h.successful_upload(alice, image, {'visibility': 'private'})
        parent, _ = req(alice, 'POST', '/api/albums', {'title': 'Password parent', 'password': 'test-album-password'}, 201)
        child, _ = req(alice, 'POST', '/api/albums', {'title': 'Password child', 'parent_id': parent['album']['id']}, 201)
        inherited, _ = h.successful_upload(alice, image, {'album_id': child['album']['id']})
        for item in [private, inherited]:
            _, denied = req(guest, 'GET', '/media/' + item['id'] + '/original', expected=404, headers={'Range': 'bytes=99999999-'})
            assert 'Content-Range' not in denied
        owner_headers = partial(alice, '/media/' + private['id'] + '/original', image, 'bytes=1-8', 1, 8)
        assert owner_headers['Cache-Control'] == 'private, no-store'
        req(guest, 'POST', '/api/albums/' + parent['album']['id'] + '/unlock', {'password': 'test-album-password'})
        headers = partial(guest, '/media/' + inherited['id'] + '/original', image, 'bytes=1-8', 1, 8)
        assert headers['Cache-Control'] == 'private, no-store'
        req(alice, 'PATCH', '/api/albums/' + parent['album']['id'], {'password': 'rotated-album-password'})
        req(guest, 'GET', '/media/' + inherited['id'] + '/original', expected=404, headers={'Range': 'bytes=0-7'})
        SCENARIOS.append('private items and password ancestors are checked before ranges, and unlocking never makes partial responses publicly cacheable')

    # The fixture is an explicit server-only storage profile, not a URL-fetch
    # bypass. It exercises private object materialization and cleanup for ranges.
    spec = importlib.util.spec_from_file_location('range_object_fixture', Path(__file__).with_name('storage-lifecycle.py'))
    fixture = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(fixture)
    fixture.OBJECTS.clear()
    fixture.REQUESTS.clear()
    fixture.FAIL_PUT = fixture.FAIL_DELETE = 0
    server = fixture.ThreadingHTTPServer(('127.0.0.1', 0), fixture.Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    profile = {'driver': 'oss', 'endpoint': f'http://127.0.0.1:{server.server_port}', 'region': 'cn-fixture-1',
               'bucket': 'range-fixture', 'access_key_id': 'fixture-id', 'access_key_secret': 'fixture-secret',
               'prefix': 'private-ranges', 'allow_http_loopback': True, 'path_style': True}
    try:
        with tempfile.TemporaryDirectory(prefix='gallery-range-object-') as temporary:
            data = Path(temporary) / 'var'
            with environment({'APP_STORAGE_DRIVER': 'oss', 'APP_STORAGE_PROFILE': 'rangefixture', 'APP_STORAGE_PROFILES': json.dumps({'rangefixture': profile})}), h.server(var_dir=data) as (base, _):
                alice = h.Client(base)
                h.register(alice, 'remote_range_alice')
                guest = h.Client(base)
                guest.session()
                public, _ = h.successful_upload(alice, image)
                private, _ = h.successful_upload(alice, image, {'visibility': 'private'})
                path = '/media/' + public['id'] + '/original'
                partial(guest, path, image, 'bytes=3-11', 3, 11)
                body, headers = req(guest, 'GET', path, expected=416, headers={'Range': 'bytes=3-1'})
                assert body == b'' and headers['Content-Range'] == f'bytes */{size}'
                assert not list((data / 'remote-read').iterdir())
                before = len(fixture.REQUESTS)
                req(guest, 'GET', '/media/' + private['id'] + '/original', expected=404, headers={'Range': 'bytes=0-7'})
                assert len(fixture.REQUESTS) == before
                body, headers = req(guest, 'HEAD', path, headers={'Range': 'bytes=0-7'})
                assert body == b'' and int(headers['Content-Length']) == size
                assert fixture.REQUESTS[-1][0] == 'HEAD' and not list((data / 'remote-read').iterdir())
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)
    SCENARIOS.append('object-backed ranges stay behind the ACL, return correct slices and remove materialized temporary files after 206 and 416')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/media-range5.py', 'synthetic_data_only': True,
              'scope': 'focused single-byte media ranges using synthetic PNG and local OSS fixture; video decoding is tested separately',
              'reference': 'https://www.rfc-editor.org/rfc/rfc9110.html',
              'limitations': ['HEAD ignores Range; unconfirmed If-Range returns full 200', 'multiple ranges are rejected with 416',
                              'object-backed GET downloads the bounded full object before serving the requested interval']}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, cleanup='owned PHP/object-fixture services and temporary SQLite/media removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' focused media-range workflows')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'media-range-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
