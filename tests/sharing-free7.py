#!/usr/bin/env python3
"""Focused synthetic oEmbed XML/video metadata, privacy and no-public-cache checks."""
from __future__ import annotations

from html.parser import HTMLParser
import json
from pathlib import Path
import sqlite3
import subprocess
import urllib.parse
import xml.etree.ElementTree as ET

import integration as h

OUT = Path('/tmp/evidence/validation/free7')
SCENARIOS = []
REQUESTS = 0


def request(client, path, expected=200, method='GET', body=None):
    global REQUESTS
    status, data, headers = client.mutate(method, path, body)
    REQUESTS += 1
    assert status == expected, (method, path, status, data)
    return data, headers


def embed(image, base, **fields):
    return '/oembed?' + urllib.parse.urlencode({'url': base + '/image/' + image['id'], **fields})


def xml(client, image, base, **fields):
    body, headers = request(client, embed(image, base, format='xml', **fields))
    assert isinstance(body, bytes)
    assert headers.get_content_type() in ('text/xml', 'application/xml')
    assert headers.get_content_charset().lower() == 'utf-8'
    assert 'no-store' in headers['Cache-Control'] and 'private' in headers['Cache-Control']
    assert set(x.strip().lower() for x in headers['Vary'].split(',')) >= {'cookie', 'authorization'}
    root = ET.fromstring(body)
    assert root.tag == 'oembed' and all(not list(child) for child in root)
    return {child.tag: child.text or '' for child in root}, body


def upload(client, png, **fields):
    status, body, _ = client.upload(png, fields)
    assert status == 201, (status, body)
    return body['items'][0]


class VideoHTML(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.elements = []
        self.closed = []
        self.text = ''

    def handle_starttag(self, tag, attrs):
        self.elements.append((tag, dict(attrs)))

    def handle_endtag(self, tag):
        self.closed.append(tag)

    def handle_data(self, data):
        self.text += data


def main():
    png = subprocess.check_output(['php', '-r', '$i=imagecreatetruecolor(1600,900);imagefill($i,0,0,imagecolorallocate($i,30,120,190));imagepng($i);imagedestroy($i);'])
    with h.server() as (base, var):
        owner, guest = h.Client(base), h.Client(base)
        user = h.register(owner, 'sharing_free7_owner')
        title = 'Synthetic & <sky> "quotes" 中文'
        photo = upload(owner, png, title=title)
        data, headers = request(guest, embed(photo, base))
        parsed, raw = xml(guest, photo, base)
        assert parsed == {key: str(value) for key, value in data.items()}
        assert parsed['title'] == title and b'&amp;' in raw and b'&lt;sky&gt;' in raw
        assert parsed['type'] == 'photo' and parsed['version'] == '1.0'
        assert (int(parsed['width']), int(parsed['height'])) == (1280, 720)
        smaller, _ = xml(guest, photo, base, maxwidth=400, maxheight=200)
        assert (int(smaller['width']), int(smaller['height'])) == (320, 180)
        assert smaller['url'].endswith('/thumb')
        forbidden = {'password_hash', 'original_path', 'medium_path', 'thumb_path', 'storage_profile', 'storage_fingerprint', 'sha256', 'delete_hash'}
        assert not forbidden.intersection(parsed)
        for fields in [{'format': 'rss'}, {'maxwidth': 0}, {'maxheight': 8193}, {'maxwidth': 100}, {'format[]': 'xml'}]:
            request(guest, embed(photo, base, **fields), 422)
        for url in ['https://other.invalid/image/' + photo['id'], base + '/media/' + photo['id'] + '/original', base + '/image/' + photo['id'] + '#fragment', base.replace('://', '://name:pass@') + '/image/' + photo['id']]:
            request(guest, '/oembed?' + urllib.parse.urlencode({'url': url}), 422)
        request(guest, embed(photo, base), 405, method='POST', body={})
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute('INSERT INTO legacy_aliases(path,kind,target_id,variant) VALUES(?,?,?,NULL)', ('/image/legacyFixtureId', 'image', photo['id']))
            db.execute('UPDATE users SET profile_private=1 WHERE id=?', (user['id'],))
        alias, _ = request(guest, '/oembed?' + urllib.parse.urlencode({'url': base + '/image/legacyFixtureId', 'format': 'xml'}))
        assert ET.fromstring(alias).findtext('url') == parsed['url']
        hidden_author, _ = xml(guest, photo, base)
        assert 'author_name' not in hidden_author and 'author_url' not in hidden_author
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute('UPDATE users SET profile_private=0 WHERE id=?', (user['id'],))
        SCENARIOS.append('photo XML and JSON agree, text is escaped, legacy viewer aliases resolve, dimensions and formats are validated, hidden profiles omit author metadata')

        video = upload(owner, png, title='<script>synthetic metadata only</script>')
        # oEmbed reads metadata only. Keep this fixture explicit: its source is
        # a synthetic PNG; these assertions do not claim video decoding/playback.
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE images SET mime='video/webm',extension='webm',width=1920,height=1080 WHERE id=?", (video['id'],))
        payload, headers = request(guest, embed(video, base, maxwidth=640, maxheight=400))
        vxml, _ = xml(guest, video, base, maxwidth=640, maxheight=400)
        assert payload['type'] == 'video' and (payload['width'], payload['height']) == (640, 360)
        assert vxml == {key: str(value) for key, value in payload.items()}
        parser = VideoHTML(); parser.feed(payload['html'])
        assert len(parser.elements) == 1 and parser.elements[0][0] == 'video'
        attrs = parser.elements[0][1]
        assert attrs['src'] == base + '/media/' + video['id'] + '/original'
        assert attrs['poster'] == base + '/media/' + video['id'] + '/medium'
        assert (attrs['width'], attrs['height']) == ('640', '360')
        assert 'controls' in attrs and 'playsinline' in attrs and attrs['preload'] == 'metadata'
        assert parser.closed == ['video'] and parser.text == ''
        assert not any(name.startswith('on') for name in attrs) and '<script' not in payload['html']
        full, _ = request(guest, embed(video, base))
        assert (full['width'], full['height']) == (1920, 1080)
        narrow, _ = request(guest, embed(video, base, maxwidth=300, maxheight=100))
        assert 1 <= narrow['width'] <= 300 and 1 <= narrow['height'] <= 100
        SCENARIOS.append('video metadata returns bounded non-upscaled dimensions and one escaped canonical video element in both formats, without claiming playback')

        private = upload(owner, png, visibility='private')
        unlisted = upload(owner, png, visibility='unlisted')
        for format in ['json', 'xml']:
            request(guest, embed(private, base, format=format), 404)
            request(owner, embed(private, base, format=format), 401)
            request(guest, embed(unlisted, base, format=format), 401)
            request(owner, embed(unlisted, base, format=format))
        protected, _ = request(owner, '/api/albums', 201, method='POST', body={'title': 'Synthetic password album', 'password': 'album-password-123'})
        album = protected['album']
        guarded = upload(owner, png, album_id=album['id'])
        request(owner, embed(guarded, base, format='xml'), 401)
        request(guest, embed(guarded, base, format='xml'), 404)
        guest.session()
        request(guest, '/api/albums/' + album['id'] + '/unlock', method='POST', body={'password': 'album-password-123'})
        request(guest, embed(guarded, base, format='xml'), 401)
        SCENARIOS.append('private, unlisted and password-protected media retain their metadata ACL in JSON and XML, including owner and unlocked browser grants')

        for state in ['pending', 'rejected']:
            with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
                db.execute('UPDATE images SET moderation_status=? WHERE id=?', (state, photo['id']))
            request(owner, embed(photo, base, format='xml'), 404)
            request(guest, embed(photo, base), 404)
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE images SET moderation_status='approved',expires_at='2000-01-01T00:00:00Z' WHERE id=?", (photo['id'],))
        request(owner, embed(photo, base, format='xml'), 404)
        request(guest, embed(photo, base), 404)
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute('UPDATE images SET expires_at=NULL WHERE id=?', (photo['id'],))
            db.execute('UPDATE users SET content_blocked=1 WHERE id=?', (user['id'],))
        request(owner, embed(photo, base, format='xml'), 404)
        request(guest, embed(photo, base), 404)
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("UPDATE users SET content_blocked=0,status='disabled' WHERE id=?", (user['id'],))
        request(guest, embed(photo, base, format='xml'), 404)
        SCENARIOS.append('moderation, expiry, blocked content and disabled owners cannot become embeddable even through a previous owner browser session')

    with h.server(site_private=True) as (base, _):
        owner, guest = h.Client(base), h.Client(base)
        h.register(owner, 'sharing_free7_private')
        photo = upload(owner, png)
        request(guest, embed(photo, base, format='xml'), 401)
        xml(owner, photo, base)
    with h.server(features={'oembed': False}) as (base, _):
        guest = h.Client(base)
        request(guest, '/oembed?' + urllib.parse.urlencode({'url': base + '/image/' + 'a' * 20, 'format': 'xml'}), 403)
    SCENARIOS.append('private-site login gate and disabled oEmbed module remain enforced for XML as for JSON')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/sharing-free7.py', 'synthetic_data_only': True,
              'scope': 'oEmbed photo XML, bounded video metadata and authorization; no production data or cloud writes',
              'video_fixture_metadata_only': True,
              'request_count_scope': 'targeted assertions; excludes registration and fixture upload preparation'}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, group_count=len(SCENARIOS), http_requests=REQUESTS,
                      cleanup='owned temporary PHP services and synthetic SQLite/media/session files removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' focused free sharing workflows')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error), http_requests=REQUESTS)
        raise
    finally:
        (OUT / 'sharing-free-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
