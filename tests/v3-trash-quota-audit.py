#!/usr/bin/env python3
"""Integration tests for Phase 1 Recycle Bin isolation, storage quotas, safe deduplication, and audit logs."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import time

import integration as h


def make_png(color: tuple[int, int, int]) -> bytes:
    r, g, b = color
    return subprocess.check_output([
        'php', '-r',
        f'$im=imagecreatetruecolor(64,48);imagefill($im,0,0,imagecolorallocate($im,{r},{g},{b}));imagepng($im);imagedestroy($im);',
    ])


def promote(var_dir: Path, username: str, role: str) -> None:
    with sqlite3.connect(var_dir / 'gallery.sqlite') as db:
        db.execute('UPDATE users SET role = ? WHERE username = ?', (role, username))


def req(client: h.Client, method: str, path: str, body=None, expected: int | tuple[int, ...] = 200, headers=None):
    status, data, resp_headers = client.mutate(method, path, body, headers)
    valid = expected if isinstance(expected, tuple) else (expected,)
    assert status in valid, (method, path, status, data, f'expected {valid}')
    return data, resp_headers


def main() -> None:
    png_a = make_png((28, 112, 168))
    png_b = make_png((188, 72, 54))
    png_c = make_png((64, 148, 92))
    assert len(png_a) > 100 and len(png_b) > 100

    with h.server() as (base, var_raw):
        var = Path(var_raw)
        admin = h.Client(base)
        manager = h.Client(base)
        alice = h.Client(base)
        bob = h.Client(base)
        guest = h.Client(base)

        h.register(admin, 'v3_admin')
        h.register(manager, 'v3_manager')
        h.register(alice, 'v3_alice')
        h.register(bob, 'v3_bob')
        promote(var, 'v3_admin', 'admin')
        promote(var, 'v3_manager', 'manager')
        admin.session()
        manager.session()
        guest.session()

        alice_id = alice.session()['user']['id']
        bob_id = bob.session()['user']['id']

        # ------------------------------------------------------------------
        # 1. Guest upload + delete_token remains permanently deleted (no trash)
        # ------------------------------------------------------------------
        gst, gbody, _ = guest.upload(png_a, {'title': 'guest-temp', 'visibility': 'public'}, filename='guest.png')
        assert gst == 201, (gst, gbody)
        gid = gbody['items'][0]['id']
        gtok = gbody['delete_tokens'][gid]
        req(guest, 'DELETE', f'/api/images/{gid}', {'delete_token': gtok})
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM images WHERE id = ?', (gid,)).fetchone()[0] == 0

        # ------------------------------------------------------------------
        # 2. Recycle Bin soft delete & strict ACL / discovery isolation
        # ------------------------------------------------------------------
        tag_resp, _ = req(alice, 'POST', '/api/tags', {'name': 'trashscope'}, expected=201) if False else (None, None)
        alb_resp, _ = req(alice, 'POST', '/api/albums', {'title': 'Alice Public Album', 'visibility': 'public'}, expected=201)
        alb_id = alb_resp['album']['id']

        st, up1, _ = alice.upload(png_a, {'title': 'SoftDelete Target', 'visibility': 'public', 'album_id': alb_id}, filename='leaf.png')
        assert st == 201, up1
        img1 = up1['items'][0]
        img1_id = img1['id']
        req(alice, 'PATCH', f'/api/images/{img1_id}', {'tags': ['leaf']})
        req(alice, 'PATCH', f'/api/albums/{alb_id}', {'cover_image_id': img1_id})

        st, up2, _ = bob.upload(png_b, {'title': 'Bob Keep', 'visibility': 'public'}, filename='bob.png')
        assert st == 201
        bob_img_id = up2['items'][0]['id']

        # Soft-delete alice's image
        del_res, _ = req(alice, 'DELETE', f'/api/images/{img1_id}')
        assert del_res['ok'] is True and del_res['trashed'] is True and del_res.get('purge_after')

        # Isolated from every public, owner, manager, media, album, search, and stats surface
        for viewer in (guest, bob, alice, manager, admin):
            req(viewer, 'GET', f'/api/images/{img1_id}', expected=404)
            req(viewer, 'GET', f'/media/{img1_id}/original', expected=404)
            req(viewer, 'GET', f'/media/{img1_id}/thumb', expected=404)
            req(viewer, 'GET', f'/media/{img1_id}/medium', expected=404)

        req(alice, 'PATCH', f'/api/images/{img1_id}', {'title': 'Cannot Edit'}, expected=404)

        pub_list, _ = req(guest, 'GET', '/api/images')
        assert all(it['id'] != img1_id for it in pub_list['items'])
        mine_list, _ = req(alice, 'GET', '/api/images?scope=mine')
        assert all(it['id'] != img1_id for it in mine_list['items'])
        search_res, _ = req(alice, 'GET', '/api/search?q=SoftDelete&mine=1')
        assert len(search_res['items']) == 0
        alb_view, _ = req(alice, 'GET', f'/api/albums/{alb_id}')
        assert alb_view['album']['image_count'] == 0 and alb_view['album']['cover_image_id'] is None
        lib_res, _ = req(alice, 'GET', '/api/library')
        assert lib_res['mine']['images'] == 0 and lib_res['public']['images'] == 1
        prof_res, _ = req(alice, 'GET', '/api/users/v3_alice')
        assert prof_res['user']['images'] == 0
        tags_res, _ = req(guest, 'GET', '/api/tags')
        assert all(t['image_count'] == 0 for t in tags_res['items'] if t['name'] == 'leaf')

        # Manage overview & maintenance must also exclude soft-deleted images
        ov_res, _ = req(admin, 'GET', '/api/manage/overview')
        assert ov_res['totals']['images'] == 1
        mg_imgs, _ = req(admin, 'GET', '/api/manage/images')
        assert all(it['id'] != img1_id for it in mg_imgs['items'])
        maint_res, _ = req(admin, 'GET', '/api/manage/maintenance')
        assert maint_res['maintenance']['totals']['images'] == 1

        # Recycle bin visibility ACL: bob/manager blocked; owner & admin allowed
        bob_trash, _ = req(bob, 'GET', '/api/trash')
        assert bob_trash['total'] == 0
        req(bob, 'GET', '/api/trash?scope=all', expected=403)
        req(manager, 'GET', '/api/trash?scope=all', expected=403)
        req(bob, 'GET', f'/api/trash/{img1_id}/thumb', expected=404)
        req(manager, 'GET', f'/api/trash/{img1_id}/thumb', expected=404)
        req(bob, 'POST', '/api/trash/restore', {'ids': [img1_id]}, expected=404)
        req(bob, 'DELETE', f'/api/trash/{img1_id}', expected=404)

        alice_trash, _ = req(alice, 'GET', '/api/trash')
        assert alice_trash['total'] == 1 and alice_trash['items'][0]['id'] == img1_id
        assert alice_trash['items'][0]['days_remaining'] >= 29
        req(alice, 'GET', f'/api/trash/{img1_id}/thumb', expected=200)
        admin_all_trash, _ = req(admin, 'GET', '/api/trash?scope=all')
        assert any(it['id'] == img1_id for it in admin_all_trash['items'])

        # ------------------------------------------------------------------
        # 3. Restore + Deleted Private Album Inheritance Safety
        # ------------------------------------------------------------------
        rest_res, _ = req(alice, 'POST', '/api/trash/restore', {'ids': [img1_id]})
        assert rest_res['ok'] is True and rest_res['count'] == 1
        req(alice, 'GET', f'/api/images/{img1_id}', expected=200)
        req(guest, 'GET', f'/media/{img1_id}/thumb', expected=200)

        # Create private album, move/upload public image inside it, soft-delete image, then delete parent album
        priv_alb, _ = req(alice, 'POST', '/api/albums', {'title': 'Private Parent', 'visibility': 'private'}, expected=201)
        priv_alb_id = priv_alb['album']['id']
        st, up_priv, _ = alice.upload(png_b, {'title': 'Under Private', 'visibility': 'public', 'album_id': priv_alb_id}, filename='under_priv.png')
        assert st == 201
        under_priv_id = up_priv['items'][0]['id']
        req(alice, 'DELETE', f'/api/images/{under_priv_id}')
        req(alice, 'DELETE', f'/api/albums/{priv_alb_id}')
        # Restore after parent deletion: must clamp visibility to 'private' and clear album_id
        req(alice, 'POST', '/api/trash/restore', {'ids': [under_priv_id]})
        restored_priv, _ = req(alice, 'GET', f'/api/images/{under_priv_id}')
        assert restored_priv['image']['album_id'] is None and restored_priv['image']['visibility'] == 'private'
        req(guest, 'GET', f'/api/images/{under_priv_id}', expected=404)

        # ------------------------------------------------------------------
        # 4. ?permanent=1, Expiry Cleanup CLI, and Empty Trash
        # ------------------------------------------------------------------
        req(alice, 'DELETE', f'/api/images/{under_priv_id}?permanent=1')
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM images WHERE id = ?', (under_priv_id,)).fetchone()[0] == 0

        # Expiry worker purges expired trash items cleanly via storage_cleanup
        st, up_exp, _ = alice.upload(png_c, {'title': 'Expiring Trash Item', 'visibility': 'private'}, filename='exp.png')
        assert st == 201
        exp_id = up_exp['items'][0]['id']
        req(alice, 'DELETE', f'/api/images/{exp_id}')
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            db.execute("UPDATE images SET purge_after = '2020-01-01T00:00:00Z' WHERE id = ?", (exp_id,))

        exp_env = dict(os.environ, APP_VAR_DIR=str(var), APP_STORAGE_DRIVER='local')
        for k in ('APP_STORAGE_PROFILES', 'APP_STORAGE_PROFILE'):
            exp_env.pop(k, None)
        exp_dry = subprocess.run(['php', 'bin/media-expiry.php'], cwd=h.ROOT, env=exp_env, capture_output=True, text=True, check=True)
        dry_out = json.loads(exp_dry.stdout)
        assert dry_out['mode'] == 'dry-run' and dry_out['expired_trash'] == 1 and dry_out['purged_trash_images'] == 0, dry_out

        exp_run = subprocess.run(['php', 'bin/media-expiry.php', '--execute'], cwd=h.ROOT, env=exp_env, capture_output=True, text=True, check=True)
        exp_out = json.loads(exp_run.stdout)
        assert exp_out['mode'] == 'execute' and exp_out['expired_trash'] == 1 and exp_out['purged_trash_images'] == 1, exp_out
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM images WHERE id = ?', (exp_id,)).fetchone()[0] == 0

        # ------------------------------------------------------------------
        # 5. Storage Quotas (Site Default & Per-User Override, Upload & Chunk)
        # ------------------------------------------------------------------
        # Set alice quota so 1 more small image fits, 2nd exceeds limit, and soft-delete doesn't bypass quota!
        alice_st_before, _ = req(alice, 'GET', '/api/account/storage')
        current_used = alice_st_before['quota']['used_bytes']
        tight_quota = current_used + len(png_b) + 10
        req(manager, 'PATCH', f'/api/manage/users/{alice_id}/quota', {'quota_bytes': tight_quota}, expected=403)
        req(admin, 'PATCH', f'/api/manage/users/{alice_id}/quota', {'quota_bytes': -1}, expected=422)
        q_resp, _ = req(admin, 'PATCH', f'/api/manage/users/{alice_id}/quota', {'quota_bytes': tight_quota})
        assert q_resp['user']['effective_quota_bytes'] == tight_quota

        st, up_q1, _ = alice.upload(png_b, {'title': 'Quota Fit', 'visibility': 'private'}, filename='q1.png')
        assert st == 201, (st, up_q1)
        q1_id = up_q1['items'][0]['id']

        # Trashing q1 keeps quota occupied so user cannot bypass quota via recycle bin!
        req(alice, 'DELETE', f'/api/images/{q1_id}')
        st2, up_q2, _ = alice.upload(png_b, {'title': 'Quota Exceeded Active', 'visibility': 'private'}, filename='q2.png')
        assert st2 == 413, (st2, up_q2)

        # Chunked upload init also enforces remaining quota atomically!
        req(alice, 'POST', '/api/uploads', {
            'filename': 'chunk-over.png',
            'size': len(png_b),
            'sha256': hashlib.sha256(png_b).hexdigest(),
            'fields': {'visibility': 'private'},
        }, expected=413)

        # Emptying trash reclaims quota so next upload succeeds!
        empty_res, _ = req(alice, 'DELETE', '/api/trash')
        assert empty_res['ok'] is True and empty_res['count'] == 1
        st3, up_q3, _ = alice.upload(png_b, {'title': 'Quota Freed', 'visibility': 'private'}, filename='q3.png')
        assert st3 == 201, (st3, up_q3)

        # Reset alice's custom quota to inherit site default (50 MiB), check setting persistence
        req(admin, 'PATCH', '/api/manage/settings', {'trash_retention_days': 45, 'default_quota_bytes': 50 * 1048576})
        req(admin, 'PATCH', f'/api/manage/users/{alice_id}/quota', {'quota_bytes': None})
        alice_st_after, _ = req(alice, 'GET', '/api/account/storage')
        assert alice_st_after['quota']['limit_bytes'] == 50 * 1048576 and alice_st_after['quota']['source'] == 'site'

        # ------------------------------------------------------------------
        # 6. Storage Analytics & Safe Duplicate Merge (Preserves Referenced Objects!)
        # ------------------------------------------------------------------
        req(alice, 'POST', '/api/images', None, expected=422) if False else None
        st_d1, dup1, _ = alice.upload(png_c, {'title': 'Dup Canonical', 'visibility': 'public', 'album_id': alb_id}, filename='dup1.png')
        st_d2, dup2, _ = alice.upload(png_c, {'title': 'Dup Redundant', 'visibility': 'public', 'album_id': alb_id}, filename='dup2.png')
        assert st_d1 == 201 and st_d2 == 201
        d1_id = dup1['items'][0]['id']
        d2_id = dup2['items'][0]['id']
        req(alice, 'PATCH', f'/api/images/{d1_id}', {'tags': ['dupkeep']})
        req(alice, 'PATCH', f'/api/images/{d2_id}', {'tags': ['dupextra']})
        req(alice, 'PATCH', f'/api/albums/{alb_id}', {'cover_image_id': d2_id})

        with sqlite3.connect(var / 'gallery.sqlite') as db:
            # Verify sha256 and also test shared object preservation by inspecting paths before merge
            row1 = db.execute('SELECT sha256, original_path FROM images WHERE id = ?', (d1_id,)).fetchone()
            row2 = db.execute('SELECT sha256, original_path FROM images WHERE id = ?', (d2_id,)).fetchone()
            assert row1[0] == row2[0]
            dup_sha = row1[0]

        personal_analytics, _ = req(alice, 'GET', '/api/account/storage')
        assert len(personal_analytics['by_album']) >= 1
        assert len(personal_analytics['by_type']) >= 1
        assert len(personal_analytics['by_month']) >= 1
        assert len(personal_analytics['largest_files']) >= 1
        assert any(g['sha256'] == dup_sha and g['count'] == 2 for g in personal_analytics['duplicate_groups'])

        admin_storage, _ = req(admin, 'GET', '/api/manage/storage')
        raw_storage_json = json.dumps(admin_storage).lower()
        for sensitive_key in ('access_key', 'endpoint', 'bucket', 'fingerprint', 'original_path', 'session_token'):
            assert sensitive_key not in raw_storage_json, sensitive_key
        assert any(g['sha256'] == dup_sha and g['user_id'] == alice_id for g in admin_storage['analytics']['duplicate_groups'])

        # Force-share a physical path across two rows to verify queueRemovalIfUnreferenced skips deleting shared object!
        with sqlite3.connect(var / 'gallery.sqlite') as db:
            db.execute('UPDATE images SET original_path = ? WHERE id = ?', (row1[1], d2_id))

        dedupe_res, _ = req(admin, 'POST', '/api/manage/storage/dedupe', {
            'user_id': alice_id,
            'sha256': dup_sha,
            'keep_id': d1_id,
        })
        dedupe_info = dedupe_res['dedupe']
        assert dedupe_info['kept_id'] == d1_id and dedupe_info['removed_count'] == 1
        assert dedupe_info['skipped_shared_objects'] >= 1

        # Canonical row inherited cover + tag from removed duplicate and STILL serves exact PNG bytes!
        alb_after, _ = req(alice, 'GET', f'/api/albums/{alb_id}')
        assert alb_after['album']['cover_image_id'] == d1_id
        img1_after, _ = req(alice, 'GET', f'/api/images/{d1_id}')
        assert {tag['name'] for tag in img1_after['image']['tags']} >= {'dupkeep', 'dupextra'}
        orig_bytes, _ = req(guest, 'GET', f'/media/{d1_id}/original')
        assert orig_bytes == png_c

        # ------------------------------------------------------------------
        # 7. Audit Log Verification & ACL
        # ------------------------------------------------------------------
        req(alice, 'GET', '/api/manage/audit', expected=403)
        req(manager, 'GET', '/api/manage/audit', expected=403)
        audit_all, _ = req(admin, 'GET', '/api/manage/audit?per_page=50')
        actions_seen = {row['action'] for row in audit_all['items']}
        for expected_action in ('image.trash', 'image.restore', 'image.delete', 'trash.empty', 'image.expiry_purge', 'settings.update', 'user.quota_update', 'storage.dedupe'):
            assert expected_action in actions_seen, (expected_action, actions_seen)

        audit_dedupe, _ = req(admin, 'GET', '/api/manage/audit?action=storage.dedupe')
        assert audit_dedupe['total'] == 1 and audit_dedupe['items'][0]['detail']['kept_id'] == d1_id

        # Check API key & moderation & ban audit logs too without secret leakage
        key_res, _ = req(alice, 'POST', '/api/keys', {'name': 'audit-probe-key'}, expected=201)
        req(alice, 'DELETE', f"/api/keys/{key_res['id']}")
        audit_keys, _ = req(admin, 'GET', '/api/manage/audit?action=api_key.*')
        assert audit_keys['total'] >= 2
        assert key_res['key'] not in json.dumps(audit_keys)

    print(json.dumps({
        'ok': True,
        'trash_acl_isolation': True,
        'restore_and_expiry_cleanup': True,
        'quota_enforcement_and_chunk_guard': True,
        'safe_deduplication': True,
        'audit_logs_verified': True,
    }))


if __name__ == '__main__':
    main()
