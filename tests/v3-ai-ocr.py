#!/usr/bin/env python3
"""Integration test for PageNest Gallery v3 Phase 5:
1) Default ai_tagging=false isolation (HTTP 403 on all AI endpoints, CLI worker returns enabled=false with 0 calls)
2) Under ai_tagging=true: encrypted API key storage (no plaintext leaks in DB/API/audit), strict SSRF guard
   (blocks 127.0.0.1 by default, permanently blocks 169.254.169.254/RFC1918 even with allow_loopback=true)
3) Manual /api/images/:id/ai-analyze (owner/admin ACL, non-image/trashed rejection, deduplicated active jobs),
   auto_on_upload non-blocking enqueue, /api/manage/ai/backfill, bin/ai-worker.php --dry-run & --execute
4) Mock OpenAI-compatible Vision HTTP server: ai_caption, ocr_text, normalized deduped tags (cap 10),
   immediate FTS5 searchability for CJK/EN OCR words & captions, and exponential backoff retry -> terminal failed.
"""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import threading
import urllib.parse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def req(client: h.Client, method: str, path: str, body=None, expected=200, headers=None):
    if method == 'GET':
        st, data, hdrs = client.request('GET', path, None, headers)
    else:
        st, data, hdrs = client.mutate(method, path, body, headers)
    if isinstance(expected, (tuple, list, set)):
        assert st in expected, f'{method} {path} expected {expected}, got {st}: {data}'
    else:
        assert st == expected, f'{method} {path} expected {expected}, got {st}: {data}'
    return data, hdrs


def make_png(color: tuple[int, int, int], width: int = 80, height: int = 60) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor({width},{height});imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def promote_user(var_dir: Path, user_id: str, role: str) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute('UPDATE users SET role = ? WHERE id = ?', (role, user_id))
        db.commit()


def test_default_disabled_isolation() -> None:
    png = make_png((30, 90, 70))
    with h.server() as (base, var_dir):
        admin = h.Client(base)
        u = h.register(admin, 'ai_off_admin')
        promote_user(var_dir, u['id'], 'admin')
        admin.session()

        feats, _ = req(admin, 'GET', '/api/features')
        assert feats['features']['ai_tagging'] is False

        st, up, _ = admin.upload(png, {'title': 'Disabled Feature Shot', 'visibility': 'public'}, filename='off.png')
        assert st == 201, (st, up)
        img_id = up['items'][0]['id']

        req(admin, 'GET', '/api/manage/ai', expected=403)
        req(admin, 'PATCH', '/api/manage/ai', {'model': 'gpt-4o-mini'}, expected=403)
        req(admin, 'POST', '/api/manage/ai/backfill', {'limit': 10}, expected=403)
        req(admin, 'GET', '/api/manage/ai/jobs', expected=403)
        req(admin, 'POST', f'/api/images/{img_id}/ai-analyze', {}, expected=403)

        worker_exec = json.loads(subprocess.check_output(
            ['php', str(h.ROOT / 'bin/ai-worker.php'), f'--var={var_dir}', '--execute'],
            text=True,
        ))
        assert worker_exec['ok'] is True and worker_exec['enabled'] is False
        assert worker_exec['writes_performed'] is False

        worker_dry = json.loads(subprocess.check_output(
            ['php', str(h.ROOT / 'bin/ai-worker.php'), f'--var={var_dir}', '--dry-run'],
            text=True,
        ))
        assert worker_dry['ok'] is True and worker_dry['enabled'] is False


def test_ai_ocr_pipeline_and_security() -> None:
    requests_seen: list[dict] = []
    lock = threading.Lock()
    fail_mode = {'enabled': False}

    class MockOpenAiHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            length = int(self.headers.get('Content-Length', '0'))
            raw = self.rfile.read(length)
            body = json.loads(raw.decode('utf-8'))
            with lock:
                requests_seen.append({
                    'path': self.path,
                    'headers': {k.lower(): v for k, v in self.headers.items()},
                    'body': body,
                })
            if fail_mode['enabled'] or self.path.startswith('/fail'):
                self.send_response(502)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({'error': {'message': 'Upstream overload for sk-phase5-secret-key-999'}}).encode('utf-8'))
                return

            user_msg = body['messages'][1]['content']
            assert isinstance(user_msg, list) and any(p.get('type') == 'image_url' for p in user_msg)
            image_url = next(p['image_url']['url'] for p in user_msg if p.get('type') == 'image_url')
            assert image_url.startswith(('data:image/webp;base64,', 'data:image/png;base64,')), image_url[:40]

            result_json = {
                'caption': 'Sunset Pine Harbor Dashboard Screenshot',
                'tags': [
                    'Dashboard', 'dashboard', 'Receipt, Scan', 'Pine', 'Harbor',
                    'Finance', 'UI', 'Chart', 'Screenshot', 'Cloud', 'Billing', 'Extra11', 'Extra12',
                ],
                'ocr_text': '报销发票凭证 INVOICE_ALPHA_9021\n收款方：松林云图库测试',
            }
            payload = {
                'id': 'chatcmpl-mock-1',
                'object': 'chat.completion',
                'choices': [
                    {
                        'index': 0,
                        'message': {
                            'role': 'assistant',
                            'content': json.dumps(result_json, ensure_ascii=False),
                        },
                        'finish_reason': 'stop',
                    }
                ],
            }
            encoded = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def log_message(self, format, *args):
            return

    mock_srv = ThreadingHTTPServer(('127.0.0.1', 0), MockOpenAiHandler)
    mock_port = mock_srv.server_address[1]
    mock_thread = threading.Thread(target=mock_srv.serve_forever, daemon=True)
    mock_thread.start()

    png_a = make_png((45, 110, 85))
    png_b = make_png((120, 75, 50))
    png_c = make_png((70, 90, 140))

    try:
        with h.server(features={'ai_tagging': True}) as (base, var_dir):
            admin = h.Client(base)
            alice = h.Client(base)
            bob = h.Client(base)

            admin_user = h.register(admin, 'ai_admin')
            h.register(alice, 'ai_alice')
            h.register(bob, 'ai_bob')
            promote_user(var_dir, admin_user['id'], 'admin')
            admin.session()

            # Non-admin denied admin endpoints
            req(alice, 'GET', '/api/manage/ai', expected=403)
            req(bob, 'PATCH', '/api/manage/ai', {'model': 'x'}, expected=403)
            req(alice, 'POST', '/api/manage/ai/backfill', {'limit': 5}, expected=403)

            # SSRF guard: loopback/private/metadata blocked when allow_loopback=false
            for bad_url in (
                f'http://127.0.0.1:{mock_port}/v1/chat/completions',
                f'http://localhost:{mock_port}/v1',
                f'http://[::1]:{mock_port}/v1',
                'http://169.254.169.254/latest/meta-data',
                'http://10.0.0.10/v1',
                'http://192.168.1.20/v1',
                'file:///etc/passwd',
                'https://user:pass@api.example.org/v1',
            ):
                req(admin, 'PATCH', '/api/manage/ai', {
                    'endpoint_url': bad_url,
                    'model': 'gpt-4o-mini',
                    'allow_loopback': False,
                }, expected=422)

            # Even with allow_loopback=true, cloud metadata & RFC1918 stay permanently blocked!
            for still_blocked in (
                'http://169.254.169.254/latest/meta-data',
                'http://169.254.0.1/v1',
                'http://10.0.0.10/v1',
                'http://172.16.0.5/v1',
                'http://192.168.1.20/v1',
                'file:///etc/passwd',
            ):
                req(admin, 'PATCH', '/api/manage/ai', {
                    'endpoint_url': still_blocked,
                    'model': 'gpt-4o-mini',
                    'allow_loopback': True,
                }, expected=422)

            # Save valid loopback endpoint (/v1 auto-completes to /v1/chat/completions) + encrypted API key
            secret_key = 'sk-phase5-secret-key-999'
            saved, _ = req(admin, 'PATCH', '/api/manage/ai', {
                'endpoint_url': f'http://127.0.0.1:{mock_port}/v1',
                'model': 'mock-vision-ocr',
                'api_key': secret_key,
                'allow_loopback': True,
                'auto_on_upload': False,
                'tasks': ['caption', 'tags', 'ocr'],
                'timeout_seconds': 15,
            })
            assert saved['config']['has_api_key'] is True
            assert saved['config']['configured'] is True
            assert secret_key not in json.dumps(saved)

            # Toggling allow_loopback off while endpoint is 127.0.0.1 must fail
            req(admin, 'PATCH', '/api/manage/ai', {'allow_loopback': False}, expected=422)

            state_res, _ = req(admin, 'GET', '/api/manage/ai')
            assert state_res['config']['has_api_key'] is True
            assert secret_key not in json.dumps(state_res)

            with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
                raw_cfg = db.execute("SELECT value FROM site_settings WHERE name = 'ai.vision'").fetchone()
                assert raw_cfg is not None
                assert secret_key not in raw_cfg[0]
                parsed_cfg = json.loads(raw_cfg[0])
                assert parsed_cfg['api_key_cipher'].startswith('v1:')

            audit_res, _ = req(admin, 'GET', '/api/manage/audit?per_page=20')
            assert any(row['action'] == 'ai.settings_update' for row in audit_res['items'])
            assert secret_key not in json.dumps(audit_res)

            # Upload 2 images (manual + backfill) + 1 trashed image
            st1, up1, _ = alice.upload(png_a, {'title': 'Private Invoice', 'visibility': 'private'}, filename='inv.png')
            assert st1 == 201
            img1 = up1['items'][0]['id']

            st2, up2, _ = alice.upload(png_b, {'title': 'Public Receipt', 'visibility': 'public'}, filename='rec.png')
            assert st2 == 201
            img2 = up2['items'][0]['id']

            st_trash, up_trash, _ = alice.upload(png_c, {'title': 'Trashed Pic', 'visibility': 'private'}, filename='trash.png')
            assert st_trash == 201
            img_trash = up_trash['items'][0]['id']
            req(alice, 'DELETE', f'/api/images/{img_trash}')

            # ACL & state validation on /api/images/:id/ai-analyze
            req(bob, 'POST', f'/api/images/{img1}/ai-analyze', {}, expected=404)
            req(alice, 'POST', f'/api/images/{img_trash}/ai-analyze', {}, expected=404)

            # Manual enqueue for img1 -> 201; duplicate active call -> 200 without duplicating job
            q1, _ = req(alice, 'POST', f'/api/images/{img1}/ai-analyze', {}, expected=201)
            assert q1['ok'] is True and q1['queued'] is True and q1['already_queued'] is False
            q1_dup, _ = req(alice, 'POST', f'/api/images/{img1}/ai-analyze', {}, expected=200)
            assert q1_dup['already_queued'] is True and q1_dup['job']['id'] == q1['job']['id']

            # Backfill enqueues img2 (skips img1 active job & trashed img_trash)
            bf, _ = req(admin, 'POST', '/api/manage/ai/backfill', {'limit': 50})
            assert bf['ok'] is True and bf['queued'] == 1, bf

            # Turn on auto_on_upload and upload img3 -> auto-enqueued without blocking upload
            req(admin, 'PATCH', '/api/manage/ai', {'auto_on_upload': True})
            st3, up3, _ = alice.upload(png_c, {'title': 'Auto Shot', 'visibility': 'public'}, filename='auto.png')
            assert st3 == 201
            img3 = up3['items'][0]['id']

            jobs_pending, _ = req(admin, 'GET', '/api/manage/ai/jobs?state=pending&per_page=20')
            assert jobs_pending['total'] == 3, jobs_pending

            # Dry-run CLI worker must perform 0 writes & 0 HTTP requests
            cli_env = dict(os.environ)
            cli_env['APP_FEATURES'] = json.dumps({'ai_tagging': True})
            dry = json.loads(subprocess.check_output(
                ['php', str(h.ROOT / 'bin/ai-worker.php'), f'--var={var_dir}', '--dry-run'],
                text=True,
                env=cli_env,
            ))
            assert dry['ok'] is True and dry['enabled'] is True and dry['writes_performed'] is False and dry['due'] == 3
            assert len(requests_seen) == 0

            # Execute CLI worker
            exec_res = json.loads(subprocess.check_output(
                ['php', str(h.ROOT / 'bin/ai-worker.php'), f'--var={var_dir}', '--limit=10'],
                text=True,
                env=cli_env,
            ))
            assert exec_res['ok'] is True and exec_res['done'] == 3 and exec_res['failed'] == 0 and exec_res['pending'] == 0, exec_res

            with lock:
                assert len(requests_seen) == 3
                for seen in requests_seen:
                    assert seen['path'] == '/v1/chat/completions'
                    assert seen['headers'].get('authorization') == f'Bearer {secret_key}'
                    assert seen['body']['model'] == 'mock-vision-ocr'

            # Verify ai_caption, ocr_text, and sanitized deduped tags (max 10) on img1 & img2
            detail1, _ = req(alice, 'GET', f'/api/images/{img1}')
            assert detail1['image']['ai_caption'] == 'Sunset Pine Harbor Dashboard Screenshot'
            assert 'INVOICE_ALPHA_9021' in detail1['image']['ocr_text']
            assert '报销发票凭证' in detail1['image']['ocr_text']
            tag_names = [t['name'] for t in detail1['image']['tags']]
            assert len(tag_names) <= 10 and len(tag_names) == 10, tag_names
            assert 'Receipt' in tag_names and 'Scan' in tag_names

            # Immediate FTS5 searchability for English & Chinese OCR + caption tokens
            s_en, _ = req(bob, 'GET', '/api/search?' + urllib.parse.urlencode({'q': 'INVOICE_ALPHA_9021'}))
            found_en_ids = [item['id'] for item in s_en['items']]
            assert img2 in found_en_ids and img3 in found_en_ids
            assert img1 not in found_en_ids, 'Private image OCR match must never leak to bob!'

            s_zh, _ = req(alice, 'GET', '/api/search?' + urllib.parse.urlencode({'q': '报销发票凭证', 'scope': 'mine'}))
            assert {item['id'] for item in s_zh['items']} == {img1, img2, img3}

            s_cap, _ = req(bob, 'GET', '/api/search?' + urllib.parse.urlencode({'q': 'Harbor Dashboard'}))
            assert img2 in [item['id'] for item in s_cap['items']]

            # Failure exponential backoff retry -> terminal failed after 5 attempts + sanitized error
            req(admin, 'PATCH', '/api/manage/ai', {
                'endpoint_url': f'http://127.0.0.1:{mock_port}/fail/v1/chat/completions',
                'auto_on_upload': False,
            })
            q_fail, _ = req(admin, 'POST', f'/api/images/{img2}/ai-analyze', {}, expected=201)
            fail_job_id = q_fail['job']['id']

            for attempt_num in (1, 2, 3, 4, 5):
                if attempt_num > 1:
                    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
                        db.execute("UPDATE ai_jobs SET next_attempt_at = '2020-01-01T00:00:00Z' WHERE id = ?", (fail_job_id,))
                        db.commit()
                res_retry = json.loads(subprocess.check_output(
                    ['php', str(h.ROOT / 'bin/ai-worker.php'), f'--var={var_dir}', '--limit=5'],
                    text=True,
                    env=cli_env,
                ))
                jobs_check, _ = req(admin, 'GET', f'/api/manage/ai/jobs?image_id={img2}')
                row = next(item for item in jobs_check['items'] if item['id'] == fail_job_id)
                assert row['attempts'] == attempt_num, (attempt_num, row, res_retry)
                assert secret_key not in row['last_error']
                if attempt_num < 5:
                    assert row['state'] == 'pending'
                    assert row['next_attempt_at'] > '2025-01-01T00:00:00Z'
                else:
                    assert row['state'] == 'failed'
                    assert row['finished_at'] is not None

            # Clear API key works
            cleared, _ = req(admin, 'PATCH', '/api/manage/ai', {'clear_api_key': True})
            assert cleared['config']['has_api_key'] is False
    finally:
        mock_srv.shutdown()
        mock_srv.server_close()


def main() -> None:
    test_default_disabled_isolation()
    test_ai_ocr_pipeline_and_security()
    print(json.dumps({
        'ok': True,
        'default_disabled_isolated': True,
        'encrypted_key_and_ssrf_verified': True,
        'ai_ocr_worker_and_fts5_verified': True,
        'retry_backoff_verified': True,
    }))


if __name__ == '__main__':
    main()
