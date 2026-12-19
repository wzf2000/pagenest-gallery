#!/usr/bin/env python3
"""Integration tests for PageNest Gallery v3.4 — Wave D:
1. Resumable cross-profile storage migration CLI (bin/storage-migrate.php):
   - --dry-run performs zero writes (DB + mock S3 object store)
   - --batch=1 --verify-sha256 --delete-source --execute migrates incrementally
   - Subsequent --execute migrates remainder and third run is idempotent (migrated=0)
   - DB storage_profile / storage_fingerprint updated, storage_cleanup queued old keys
   - HTTP GET /media/:id/original returns 200 with exact original bytes before & after
   - Reverse --from=s3mock --to=local --image=<id> single-image migration works cleanly
2. Zero-lock-in Takeout export/import CLI (bin/export-archive.php, bin/import-archive.php):
   - Exports nested albums (default_sort=manual), colored images, tags, favorite,
     ai_caption, ocr_text, visual index fields, and Smart Album
   - --dry-run writes nothing to disk
   - manifest.json contains zero password hashes / secrets / internal storage paths
   - Media files match SHA-256 checksums
   - Imports cleanly into a fresh isolated runtime under target user (--dry-run + --execute)
   - Restores hierarchy, tags, favorites, manual order, smart album, AI/OCR, dhash/color
   - FTS5 OCR query & color: search immediately hit on target runtime
   - Second --execute is fully idempotent (images_skipped == 2, images_imported == 0)
   - Tampered media file is rejected with non-zero exit code
"""
from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h

spec = importlib.util.spec_from_file_location('object_fixture', Path(__file__).with_name('storage-lifecycle.py'))
fixture = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(fixture)


@contextlib.contextmanager
def env_override(values: dict[str, str | None]):
    original = {k: os.environ.get(k) for k in values}
    for k, v in values.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v
    try:
        yield
    finally:
        for k, v in original.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def req(client: h.Client, method: str, path: str, body=None, expected=200):
    if method == 'GET':
        st, data, hdrs = client.request('GET', path)
    else:
        st, data, hdrs = client.mutate(method, path, body)
    assert st == expected, f'{method} {path} expected {expected}, got {st}: {data}'
    return data, hdrs


def make_color_png(r: int, g: int, b: int, width: int = 160, height: int = 120, mark: int = 0) -> bytes:
    php = r"""
$r = (int) $argv[1]; $g = (int) $argv[2]; $b = (int) $argv[3];
$w = (int) $argv[4]; $h = (int) $argv[5]; $mark = (int) $argv[6];
$im = imagecreatetruecolor($w, $h);
imagefill($im, 0, 0, imagecolorallocate($im, $r, $g, $b));
if ($mark > 0) {
    $shade = imagecolorallocate($im, max(0, $r - 40), min(255, $g + 35), max(0, $b - 30));
    imagefilledrectangle($im, 10 + $mark, 10, 40 + $mark, 45, $shade);
}
imagepng($im);
imagedestroy($im);
"""
    return subprocess.check_output(['php', '-r', php, str(r), str(g), str(b), str(width), str(height), str(mark)])


def run_php_cli(script: str, args: list[str], extra_env: dict[str, str | None] | None = None) -> tuple[int, dict]:
    env = dict(os.environ)
    for k in ('APP_STORAGE_AUTH_FILE', 'APP_GITHUB_AUTH_FILE', 'APP_MAIL_AUTH_FILE', 'APP_CAPTCHA_AUTH_FILE'):
        env.pop(k, None)
    if extra_env:
        for k, v in extra_env.items():
            if v is None:
                env.pop(k, None)
            else:
                env[k] = v
    res = subprocess.run(
        ['php', str(h.ROOT / script), *args],
        cwd=h.ROOT,
        env=env,
        capture_output=True,
        text=True,
    )
    raw = (res.stdout or res.stderr or '{}').strip()
    try:
        data = json.loads(raw)
    except ValueError as err:
        raise AssertionError(f'{script} returned non-JSON (rc={res.returncode}): stdout={res.stdout!r} stderr={res.stderr!r}') from err
    return res.returncode, data


def test_storage_migration() -> None:
    img1_bytes = make_color_png(220, 45, 45, mark=1)
    img2_bytes = make_color_png(38, 110, 225, mark=2)
    with tempfile.TemporaryDirectory(prefix='pg-v34-mig-') as tmp:
        var_dir = Path(tmp).resolve() / 'var'
        fixture.OBJECTS.clear()
        fixture.REQUESTS.clear()
        fixture.FAIL_PUT = 0
        fixture.FAIL_DELETE = 0
        mock_server = fixture.ThreadingHTTPServer(('127.0.0.1', 0), fixture.Handler)
        mock_thread = threading.Thread(target=mock_server.serve_forever, daemon=True)
        mock_thread.start()
        try:
            s3_profile = {
                'driver': 's3',
                'endpoint': f'http://127.0.0.1:{mock_server.server_port}',
                'region': 'us-east-1',
                'bucket': 'migrate-bucket',
                'access_key_id': 'mock-access-id',
                'access_key_secret': 'mock-access-secret',
                'prefix': 'migrated-media',
                'allow_http_loopback': True,
                'path_style': True,
            }
            storage_env = {
                'APP_STORAGE_DRIVER': 'local',
                'APP_STORAGE_PROFILE': 'local',
                'APP_STORAGE_PROFILES': json.dumps({'s3mock': s3_profile}),
            }
            with env_override(storage_env), h.server(var_dir=var_dir) as (base, _):
                alice = h.Client(base)
                h.register(alice, 'mig_alice')
                st1, up1, _ = alice.upload(img1_bytes, {'title': 'Mig One', 'visibility': 'public', 'deduplicate': 'false'}, filename='mig1.png')
                assert st1 == 201, up1
                id1 = up1['items'][0]['id']
                st2, up2, _ = alice.upload(img2_bytes, {'title': 'Mig Two', 'visibility': 'public', 'deduplicate': 'false'}, filename='mig2.png')
                assert st2 == 201, up2
                id2 = up2['items'][0]['id']

                assert len(fixture.OBJECTS) == 0
                local_before = list((var_dir / 'media').rglob('*.*'))
                assert len(local_before) == 6, local_before

                # 1. Dry-run performs zero writes.
                rc, dry = run_php_cli(
                    'bin/storage-migrate.php',
                    [f'--var={var_dir}', '--from=local', '--to=s3mock', '--batch=10', '--dry-run'],
                    storage_env,
                )
                assert rc == 0 and dry['ok'] is True and dry['mode'] == 'dry-run', dry
                assert dry['candidates'] == 2 and dry['migrated'] == 0 and dry['queued_source_deletions'] == 0, dry
                assert len(fixture.OBJECTS) == 0
                with sqlite3.connect(var_dir / 'gallery.sqlite') as db:
                    profiles = {r[0] for r in db.execute('SELECT storage_profile FROM images').fetchall()}
                    assert profiles == {'local'}, profiles

                # 2. Resumable batch=1 migration with --verify-sha256 --delete-source.
                rc, b1 = run_php_cli(
                    'bin/storage-migrate.php',
                    [f'--var={var_dir}', '--from=local', '--to=s3mock', '--batch=1', '--verify-sha256', '--delete-source', '--execute'],
                    storage_env,
                )
                assert rc == 0 and b1['ok'] is True and b1['candidates'] == 1 and b1['migrated'] == 1, b1
                assert b1['failed'] == 0 and b1['queued_source_deletions'] == 3 and b1['remaining_candidates'] == 1, b1
                assert len(fixture.OBJECTS) == 3

                # 3. Migrate remaining image.
                rc, b2 = run_php_cli(
                    'bin/storage-migrate.php',
                    [f'--var={var_dir}', '--from=local', '--to=s3mock', '--batch=10', '--verify-sha256', '--delete-source', '--execute'],
                    storage_env,
                )
                assert rc == 0 and b2['ok'] is True and b2['candidates'] == 1 and b2['migrated'] == 1, b2
                assert b2['failed'] == 0 and b2['queued_source_deletions'] == 3 and b2['remaining_candidates'] == 0, b2
                assert len(fixture.OBJECTS) == 6

                # 4. Verify DB fingerprints & storage_cleanup queue.
                with sqlite3.connect(var_dir / 'gallery.sqlite') as db:
                    rows = db.execute('SELECT id, storage_profile, storage_fingerprint FROM images').fetchall()
                    assert all(r[1] == 's3mock' and len(r[2]) == 64 for r in rows), rows
                    cleanup_count = db.execute("SELECT COUNT(*) FROM storage_cleanup WHERE profile = 'local'").fetchone()[0]
                    assert cleanup_count == 6, cleanup_count

                # 5. HTTP reads after migration still return 200 with exact original bytes.
                raw1, _ = req(alice, 'GET', f'/media/{id1}/original')
                raw2, _ = req(alice, 'GET', f'/media/{id2}/original')
                assert raw1 == img1_bytes and raw2 == img2_bytes
                req(alice, 'GET', f'/media/{id1}/thumb')

                # 6. Third run is strictly idempotent (migrated=0).
                rc, b3 = run_php_cli(
                    'bin/storage-migrate.php',
                    [f'--var={var_dir}', '--from=local', '--to=s3mock', '--batch=10', '--verify-sha256', '--delete-source', '--execute'],
                    storage_env,
                )
                assert rc == 0 and b3['ok'] is True and b3['candidates'] == 0 and b3['migrated'] == 0, b3

                # 7. Reverse single-image migration back to local.
                rc, rev = run_php_cli(
                    'bin/storage-migrate.php',
                    [f'--var={var_dir}', '--from=s3mock', '--to=local', f'--image={id1}', '--verify-sha256', '--delete-source', '--execute'],
                    storage_env,
                )
                assert rc == 0 and rev['ok'] is True and rev['migrated'] == 1 and rev['queued_source_deletions'] == 3, rev
                with sqlite3.connect(var_dir / 'gallery.sqlite') as db:
                    p1, fp1 = db.execute('SELECT storage_profile, storage_fingerprint FROM images WHERE id = ?', (id1,)).fetchone()
                    assert p1 == 'local' and fp1 == '', (p1, fp1)
                    s3_queued = db.execute("SELECT COUNT(*) FROM storage_cleanup WHERE profile = 's3mock'").fetchone()[0]
                    assert s3_queued == 3, s3_queued
                raw1_back, _ = req(alice, 'GET', f'/media/{id1}/original')
                assert raw1_back == img1_bytes
        finally:
            mock_server.shutdown()
            mock_server.server_close()
            mock_thread.join(timeout=3)


def test_takeout_roundtrip() -> None:
    red_png = make_color_png(222, 42, 44, mark=3)
    blue_png = make_color_png(34, 96, 226, mark=4)
    red_sha = hashlib.sha256(red_png).hexdigest()
    blue_sha = hashlib.sha256(blue_png).hexdigest()
    clean_storage_env = {'APP_STORAGE_DRIVER': None, 'APP_STORAGE_PROFILE': None, 'APP_STORAGE_PROFILES': None}

    with tempfile.TemporaryDirectory(prefix='pg-v34-takeout-') as tmp:
        root = Path(tmp).resolve()
        src_var = root / 'src_var'
        dst_var = root / 'dst_var'
        archive_dir = root / 'archive'
        tamper_dir = root / 'tampered'

        # 1. Populate source runtime.
        with env_override(clean_storage_env), h.server(
            features={'trash': True, 'smart_albums': True, 'search': True, 'albums': True, 'tags': True},
            var_dir=src_var,
        ) as (src_base, _):
            src = h.Client(src_base)
            h.register(src, 'takeout_src')

            root_alb, _ = req(src, 'POST', '/api/albums', {'title': 'Travel Root', 'description': 'Top album', 'visibility': 'public'}, 201)
            root_alb_id = root_alb['album']['id']
            child_alb, _ = req(src, 'POST', '/api/albums', {
                'title': 'Kyoto Manual',
                'description': 'Nested manual album',
                'visibility': 'public',
                'parent_id': root_alb_id,
                'default_sort': 'manual',
            }, 201)
            child_alb_id = child_alb['album']['id']

            st_r, up_r, _ = src.upload(red_png, {'title': 'Red Gate Shot', 'album_id': child_alb_id, 'visibility': 'public', 'deduplicate': 'false'}, filename='red-gate.png')
            assert st_r == 201, up_r
            red_id = up_r['items'][0]['id']
            req(src, 'PATCH', f'/api/images/{red_id}', {'tags': ['kyoto', 'torii']})

            st_b, up_b, _ = src.upload(blue_png, {'title': 'Blue Pond Shot', 'album_id': child_alb_id, 'visibility': 'public', 'deduplicate': 'false'}, filename='blue-pond.png')
            assert st_b == 201, up_b
            blue_id = up_b['items'][0]['id']
            req(src, 'PATCH', f'/api/images/{blue_id}', {'tags': ['water']})

            # Manual ordering: blue first, red second.
            req(src, 'PATCH', f'/api/albums/{child_alb_id}/order', {'image_ids': [blue_id, red_id], 'set_default_sort': True})
            req(src, 'POST', f'/api/images/{red_id}/favorite', {'favorite': True})
            req(src, 'POST', '/api/smart-albums', {
                'title': 'Red Favorites',
                'description': 'Dynamic red starred shots',
                'query_text': 'color:red favorite:1',
                'sort': 'newest',
                'visibility': 'private',
            }, 201)

            # Seed AI caption & OCR text directly on source DB and sync FTS5.
            with sqlite3.connect(src_var / 'gallery.sqlite') as db:
                db.execute(
                    'UPDATE images SET ai_caption = ?, ocr_text = ? WHERE id = ?',
                    ('Crimson torii gate at dusk', 'TAKEOUT_OCR_TOKEN_2026', red_id),
                )
                db.commit()
            rc, _ = run_php_cli('bin/rebuild-search-index.php', [f'--var={src_var}', '--execute'], clean_storage_env)
            assert rc == 0

        # 2. Export dry-run creates nothing.
        rc, exp_dry = run_php_cli(
            'bin/export-archive.php',
            [f'--var={src_var}', f'--out={archive_dir}', '--user=takeout_src', '--dry-run'],
            clean_storage_env,
        )
        assert rc == 0 and exp_dry['ok'] is True and exp_dry['mode'] == 'dry-run', exp_dry
        assert exp_dry['albums'] == 2 and exp_dry['smart_albums'] == 1 and exp_dry['images'] == 2, exp_dry
        assert exp_dry['writes_performed'] is False and not archive_dir.exists()

        # 3. Export execute writes manifest.json + originals with verified SHA-256 and zero secrets.
        rc, exp_exe = run_php_cli(
            'bin/export-archive.php',
            [f'--var={src_var}', f'--out={archive_dir}', '--user=takeout_src', '--execute'],
            clean_storage_env,
        )
        assert rc == 0 and exp_exe['ok'] is True and exp_exe['mode'] == 'execute', exp_exe
        assert exp_exe['integrity_verified'] is True and exp_exe['images'] == 2, exp_exe

        manifest_path = archive_dir / 'manifest.json'
        manifest_raw = manifest_path.read_text('utf-8')
        for forbidden in ('password_hash', '$argon2', 'secret_cipher', 'token_hash', 'delete_hash', 'api_keys', 'storage_fingerprint', 'storage_profile', 'original_path'):
            assert forbidden not in manifest_raw, f'Sensitive field leaked in manifest.json: {forbidden}'

        manifest = json.loads(manifest_raw)
        assert manifest['format'] == 'pagenest-takeout-v1' and manifest['schema_version'] >= 9, manifest
        assert len(manifest['albums']) == 2 and len(manifest['smart_albums']) == 1 and len(manifest['images']) == 2
        for entry in manifest['images']:
            exported_file = archive_dir / 'media' / entry['relative_file']
            assert exported_file.is_file(), exported_file
            assert hashlib.sha256(exported_file.read_bytes()).hexdigest() == entry['sha256']

        # 4. Import into brand-new empty isolated target runtime.
        with env_override(clean_storage_env), h.server(
            features={'trash': True, 'smart_albums': True, 'search': True, 'albums': True, 'tags': True},
            var_dir=dst_var,
        ) as (dst_base, _):
            dst = h.Client(dst_base)
            h.register(dst, 'takeout_dst')

            # Dry-run verifies integrity and performs 0 writes.
            rc, imp_dry = run_php_cli(
                'bin/import-archive.php',
                [f'--var={dst_var}', f'--in={archive_dir}', '--user=takeout_dst', '--dry-run'],
                clean_storage_env,
            )
            assert rc == 0 and imp_dry['ok'] is True and imp_dry['mode'] == 'dry-run', imp_dry
            assert imp_dry['integrity_verified'] is True and imp_dry['images_imported'] == 0 and imp_dry['images_planned'] == 2, imp_dry
            assert req(dst, 'GET', '/api/images?scope=mine')[0]['total'] == 0

            # Execute restores hierarchy, tags, favorites, manual order, smart album, AI/OCR & visual index.
            rc, imp_exe = run_php_cli(
                'bin/import-archive.php',
                [f'--var={dst_var}', f'--in={archive_dir}', '--user=takeout_dst', '--execute'],
                clean_storage_env,
            )
            assert rc == 0 and imp_exe['ok'] is True and imp_exe['mode'] == 'execute', imp_exe
            assert imp_exe['albums_created'] == 2 and imp_exe['albums_reused'] == 0, imp_exe
            assert imp_exe['smart_albums_created'] == 1, imp_exe
            assert imp_exe['images_imported'] == 2 and imp_exe['images_skipped'] == 0 and imp_exe['integrity_verified'] is True, imp_exe

            # Verify nested albums & default_sort='manual'.
            albums_res, _ = req(dst, 'GET', '/api/albums?scope=mine')
            alb_by_title = {a['title']: a for a in albums_res['items']}
            assert 'Travel Root' in alb_by_title and 'Kyoto Manual' in alb_by_title, alb_by_title
            new_root_id = alb_by_title['Travel Root']['id']
            new_child = alb_by_title['Kyoto Manual']
            assert new_child['parent_id'] == new_root_id and new_child['default_sort'] == 'manual', new_child

            # Verify manual order & restored fields inside nested album.
            child_imgs, _ = req(dst, 'GET', f"/api/images?album={new_child['id']}")
            titles = [i['title'] for i in child_imgs['items']]
            assert titles == ['Blue Pond Shot', 'Red Gate Shot'], child_imgs
            red_restored = child_imgs['items'][1]
            blue_restored = child_imgs['items'][0]
            assert red_restored['is_favorite'] is True and blue_restored['is_favorite'] is False
            assert {t['name'] for t in red_restored['tags']} == {'kyoto', 'torii'}
            assert {t['name'] for t in blue_restored['tags']} == {'water'}
            assert red_restored['ai_caption'] == 'Crimson torii gate at dusk'
            assert red_restored['ocr_text'] == 'TAKEOUT_OCR_TOKEN_2026'
            assert red_restored['has_dhash'] is True and red_restored['dominant_color']

            # Verify FTS5 OCR search & color: search hit immediately on target runtime!
            ocr_hits, _ = req(dst, 'GET', '/api/search?type=images&scope=mine&q=TAKEOUT_OCR_TOKEN_2026')
            assert {i['id'] for i in ocr_hits['items']} == {red_restored['id']}, ocr_hits

            color_hits, _ = req(dst, 'GET', '/api/search?type=images&scope=mine&q=color:red')
            assert red_restored['id'] in {i['id'] for i in color_hits['items']}, color_hits

            # Verify Smart Album works dynamically on target runtime.
            sa_list, _ = req(dst, 'GET', '/api/smart-albums?scope=mine')
            assert len(sa_list['items']) == 1 and sa_list['items'][0]['title'] == 'Red Favorites', sa_list
            sa_detail, _ = req(dst, 'GET', f"/api/smart-albums/{sa_list['items'][0]['id']}")
            assert {i['id'] for i in sa_detail['items']} == {red_restored['id']}, sa_detail

            # Verify original SHA-256 preserved via HTTP media read.
            restored_red_bytes, _ = req(dst, 'GET', f"/media/{red_restored['id']}/original")
            restored_blue_bytes, _ = req(dst, 'GET', f"/media/{blue_restored['id']}/original")
            assert hashlib.sha256(restored_red_bytes).hexdigest() == red_sha
            assert hashlib.sha256(restored_blue_bytes).hexdigest() == blue_sha

            # Idempotent re-run skips existing images and reuses albums/smart albums.
            rc, imp_dup = run_php_cli(
                'bin/import-archive.php',
                [f'--var={dst_var}', f'--in={archive_dir}', '--user=takeout_dst', '--execute'],
                clean_storage_env,
            )
            assert rc == 0 and imp_dup['ok'] is True, imp_dup
            assert imp_dup['albums_created'] == 0 and imp_dup['albums_reused'] == 2, imp_dup
            assert imp_dup['smart_albums_created'] == 0 and imp_dup['smart_albums_reused'] == 1, imp_dup
            assert imp_dup['images_imported'] == 0 and imp_dup['images_skipped'] == 2, imp_dup

            # Tampered archive media file must be rejected cleanly.
            shutil.copytree(archive_dir, tamper_dir)
            first_rel = manifest['images'][0]['relative_file']
            tamper_file = tamper_dir / 'media' / first_rel
            tamper_file.write_bytes(tamper_file.read_bytes() + b'CORRUPT')
            rc_bad, bad_res = run_php_cli(
                'bin/import-archive.php',
                [f'--var={dst_var}', f'--in={tamper_dir}', '--user=takeout_dst', '--dry-run'],
                clean_storage_env,
            )
            assert rc_bad != 0 and bad_res.get('ok') is False, (rc_bad, bad_res)


def main() -> None:
    test_storage_migration()
    test_takeout_roundtrip()
    print(json.dumps({
        'ok': True,
        'storage_migration': True,
        'takeout_roundtrip': True,
        'tamper_rejection': True,
    }))


if __name__ == '__main__':
    main()
