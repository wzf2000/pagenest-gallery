#!/usr/bin/env python3
"""Focused safe-page publishing checks; synthetic accounts and temporary SQLite only."""
from __future__ import annotations

from html.parser import HTMLParser
import json
import os
from pathlib import Path
import sqlite3
import subprocess

import integration as h

OUT = Path('/tmp/evidence/validation/shared8')
GROUPS = []
REQUESTS = 0
BROWSER_VECTORS = []


def req(client, method, path, body=None, expected=200, headers=None, csrf=True):
    global REQUESTS
    call = client.mutate if csrf else client.request
    status, data, returned = call(method, path, body, headers)
    REQUESTS += 1
    assert status == expected, (method, path, status, data)
    return data, returned


def promote(var, username, role='admin'):
    with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
        db.execute('UPDATE users SET role=? WHERE username=?', (role, username))


class SafeHTML(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.tags = []
        self.links = []

    def handle_starttag(self, tag, attrs):
        assert tag in {'p', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote',
                       'pre', 'code', 'strong', 'em', 'a', 'br', 'hr'}, tag
        self.tags.append(tag)
        for key, value in attrs:
            assert key in {'href', 'rel', 'target'}, (tag, key)
            assert tag == 'a', (tag, key)
            assert not key.startswith('on')
        if tag == 'a':
            item = dict(attrs)
            self.links.append(item)
            assert item['href'].startswith(('https://', 'http://', '/', '#', 'mailto:'))
            assert not item['href'].startswith('//')
            if item['href'].startswith(('http://', 'https://')):
                assert {'nofollow', 'noopener', 'noreferrer'} <= set(item.get('rel', '').split())


def inspect(value):
    parser = SafeHTML()
    parser.feed(value)
    BROWSER_VECTORS.append(value)
    return parser


def preview(admin, body, format='markdown', expected=200):
    data, _ = req(admin, 'POST', '/api/manage/pages/preview', {'body': body, 'format': format}, expected)
    return data.get('preview', {})


def main():
    # A shell's integration variables must not select credentials or a real runtime.
    saved = {key: value for key, value in os.environ.items() if key.startswith('APP_')}
    for key in saved:
        del os.environ[key]
    try:
        with h.server() as (base, var):
            admin, user, manager, guest = (h.Client(base) for _ in range(4))
            h.register(admin, 'page_admin')
            h.register(user, 'page_user')
            h.register(manager, 'page_manager')
            promote(var, 'page_admin')
            promote(var, 'page_manager', 'manager')
            admin.session(); manager.session(); guest.session()
            plain = '<script>window.pageProbe=1</script>\n\n**ordinary text** & "quotes"'
            page = req(admin, 'POST', '/api/manage/pages', {
                'slug': 'legacy-plain', 'title': 'Plain synthetic page', 'body': plain, 'status': 'draft',
            }, 201)[0]['page']
            assert page['format'] == 'plain'
            private = req(admin, 'GET', '/api/manage/pages/' + page['id'])[0]['page']
            assert private['body'] == plain and private['format'] == 'plain'
            req(guest, 'GET', '/api/pages/legacy-plain', expected=404)
            req(admin, 'PATCH', '/api/manage/pages/' + page['id'], {'status': 'published'})
            published = req(guest, 'GET', '/api/pages/legacy-plain')[0]['page']
            assert published['body'] == plain and published['format'] == 'plain'
            safe = inspect(published['rendered_html'])
            assert 'script' not in safe.tags and 'strong' not in safe.tags
            assert '&lt;script&gt;' in published['rendered_html']
            assert not {'id', 'status', 'created_at'} & published.keys()
            GROUPS.append('Existing plain pages preserve body text, escape markup and keep drafts private')

            markdown = ('## Useful heading\n\nA **bold** and *emphasized* paragraph with `literal <script>`.'
                        '\n\n- First item\n- Second item\n\n1. Ordered first\n2. Ordered second'
                        '\n\n> Quoted words\n\n```\n<script>literal fence</script>\n```'
                        '\n\n[Safe external](https://example.test/docs?a=1&b=2) and [Local](/page/legacy-plain).'
                        '\n\n[中文链接](https://example.test/a%20b?q=%E4%B8%AD%E6%96%87).')
            rendered = preview(admin, markdown)
            assert rendered['format'] == 'markdown'
            parsed = inspect(rendered['rendered_html'])
            assert {'h2', 'p', 'strong', 'em', 'code', 'pre', 'ul', 'ol', 'li', 'blockquote', 'a'} <= set(parsed.tags)
            assert len(parsed.links) == 3
            rich = req(admin, 'POST', '/api/manage/pages', {
                'slug': 'markdown-help', 'title': 'Markdown synthetic help', 'body': markdown,
                'format': 'markdown', 'status': 'published',
            }, 201)[0]['page']
            public = req(guest, 'GET', '/api/pages/markdown-help')[0]['page']
            assert public['format'] == 'markdown' and public['rendered_html'] == rendered['rendered_html']
            req(admin, 'PATCH', '/api/manage/pages/' + rich['id'], {'body': 'Changed **content**'})
            assert '<strong>content</strong>' in req(guest, 'GET', '/api/pages/markdown-help')[0]['page']['rendered_html']
            GROUPS.append('Safe Markdown headings, lists, inline formatting, code, quotes and vetted links preview and publish consistently')

            attacks = [
                '<svg onload="window.pageProbe=1"><script>alert(1)</script></svg>',
                '<img src=x onerror="window.pageProbe=1"><iframe srcdoc="<script>alert(1)</script>"></iframe>',
                '[execute](javascript:alert(1))', '[data](data:text/html,hello)',
                '[encoded](%6aavascript:alert(1))', '[entity](jav&#x61;script:alert(1))',
                '[relative](//example.test/steal)', '[slash](https:\\example.test/steal)',
                '[control](https://example.test/%0aevil)', '[file](file:///etc/passwd)',
                '[credentials](https://user:password@example.test/)',
                '[invalid-percent](https://example.test/%zz)',
            ]
            for value in attacks:
                output = preview(admin, value)['rendered_html']
                parser = inspect(output)
                assert not parser.links and not set(parser.tags) & {'svg', 'script', 'img', 'iframe'}
            req(admin, 'POST', '/api/manage/pages/preview', {'body': 'Body', 'format': 'html'}, 422)
            req(admin, 'POST', '/api/manage/pages', {'slug': 'future-format', 'title': 'Invalid', 'body': 'Body', 'format': 'future'}, 422)
            preview(admin, 'x' * 30001, expected=422)
            GROUPS.append('Stored HTML stays inert and unsafe, encoded, credential-bearing and control-character URLs do not become links')

            req(user, 'POST', '/api/manage/pages/preview', {'body': 'No', 'format': 'markdown'}, 403)
            req(manager, 'POST', '/api/manage/pages/preview', {'body': 'No', 'format': 'markdown'}, 403)
            req(guest, 'POST', '/api/manage/pages/preview', {'body': 'No', 'format': 'markdown'}, 401)
            req(admin, 'POST', '/api/manage/pages/preview', {'body': 'No', 'format': 'markdown'}, 403, csrf=False)
            key = req(admin, 'POST', '/api/keys', {'name': 'Synthetic page test'}, 201)[0]['key']
            bearer = h.Client(base)
            req(bearer, 'POST', '/api/manage/pages/preview', {'body': 'No', 'format': 'markdown'}, 400,
                headers={'Authorization': 'Bearer ' + key})
            req(user, 'GET', '/api/manage/pages/' + rich['id'], expected=403)
            req(admin, 'DELETE', '/api/manage/pages/' + rich['id'])
            req(guest, 'GET', '/api/pages/markdown-help', expected=404)
            GROUPS.append('Page editing and previews require an administrator browser session and CSRF; role, bearer and deletion boundaries hold')

        with h.server(features={'custom_pages': False}) as (base, var):
            admin = h.Client(base); h.register(admin, 'page_disabled'); promote(var, 'page_disabled'); admin.session()
            req(admin, 'POST', '/api/manage/pages/preview', {'body': 'Disabled', 'format': 'markdown'}, 403)
            req(admin, 'GET', '/api/pages/disabled', expected=403)
        with h.server(site_private=True) as (base, var):
            admin, guest = h.Client(base), h.Client(base)
            h.register(admin, 'private_page_admin'); promote(var, 'private_page_admin'); admin.session(); guest.session()
            req(admin, 'POST', '/api/manage/pages', {'slug': 'private-help', 'title': 'Help', 'body': '# Help', 'format': 'markdown', 'status': 'published'}, 201)
            req(guest, 'GET', '/api/pages/private-help', expected=401)
            req(admin, 'GET', '/api/pages/private-help')
            GROUPS.append('Disabling custom pages blocks backend entry points and the private-site gate still protects published content')
    finally:
        for key in list(os.environ):
            if key.startswith('APP_'): del os.environ[key]
        os.environ.update(saved)
    browser = subprocess.run(['node', str(h.ROOT / 'tests/shared-pages-browser8.mjs')],
                             input=json.dumps(BROWSER_VECTORS), text=True, capture_output=True, timeout=60)
    assert browser.returncode == 0, browser.stderr
    browser_report = json.loads(browser.stdout)
    assert browser_report['ok'] and browser_report['vectors'] == len(BROWSER_VECTORS)
    report = {'ok': True, 'format': 'shared-pages-verification-v1', 'groups': GROUPS, 'group_count': len(GROUPS),
              'http_requests': REQUESTS, 'contains_private_data': False, 'production_changed': False,
              'uses_synthetic_accounts_and_content': True, 'browser_execution_verified': True,
              'browser_security': browser_report}
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'pages-report.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report))


if __name__ == '__main__':
    main()
