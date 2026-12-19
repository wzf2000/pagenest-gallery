#!/usr/bin/env python3
"""Integration tests for PageNest Gallery v3.3 — Wave C:
1. Pure PHP GD dHash + 5-color palette extraction on upload & bin/backfill-visual-index.php (--dry-run / --execute)
2. color:red, color:blue, color:#RRGGBB search precision + invalid color 422
3. GET /api/images/:id/similar recall & ACL isolation + near-duplicates endpoints (/api/account & /api/manage)
4. Favorites toggle POST /api/images/:id/favorite, favorite:1 search, GET /api/images?scope=mine&favorite=1, cross-user privacy
5. Smart Albums CRUD, dynamic evaluation, ACL isolation (public smart album never leaks private images or favorite flags)
6. Manual Album Ordering PATCH /api/albums/:id/order & default_sort='manual' persistence + cross-user rejection
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import integration as h


def req(client: h.Client, method: str, path: str, body=None, expected=200):
    if method == 'GET':
        st, data, hdrs = client.request('GET', path)
    else:
        st, data, hdrs = client.mutate(method, path, body)
    if isinstance(expected, (tuple, list, set)):
        assert st in expected, f'{method} {path} expected {expected}, got {st}: {data}'
    else:
        assert st == expected, f'{method} {path} expected {expected}, got {st}: {data}'
    return data, hdrs


def make_scene_png(variant: str = 'base', width: int = 320, height: int = 240) -> bytes:
    """Create distinct synthetic images via PHP GD so dHash bands are rich and deterministic."""
    php = r"""
$variant = $argv[1];
$w = (int) $argv[2];
$h = (int) $argv[3];
$im = imagecreatetruecolor($w, $h);
for ($y = 0; $y < $h; $y++) {
    for ($x = 0; $x < $w; $x++) {
        if ($variant === 'red') {
            $r = 220; $g = 40; $b = 42;
        } elseif ($variant === 'blue') {
            $r = 35; $g = 95; $b = 225;
        } else {
            // Rich diagonal gradient + wave bands for a strong multi-band dHash.
            $r = (int) (($x / $w) * 200 + 25);
            $g = (int) (($y / $h) * 180 + 35);
            $b = (int) (((($x + $y) % 90) / 90) * 160 + 40);
        }
        imagesetpixel($im, $x, $y, imagecolorallocate($im, $r, $g, $b));
    }
}
if ($variant === 'base' || $variant === 'tweak' || $variant === 'private_dup') {
    imagefilledrectangle($im, (int)($w*0.12), (int)($h*0.15), (int)($w*0.42), (int)($h*0.58), imagecolorallocate($im, 250, 225, 110));
    imagefilledellipse($im, (int)($w*0.72), (int)($h*0.35), (int)($w*0.28), (int)($h*0.32), imagecolorallocate($im, 28, 65, 120));
}
if ($variant === 'tweak') {
    // Minor bottom-right dot tweak -> different SHA-256, tiny Hamming distance (<= 2).
    imagefilledrectangle($im, $w - 14, $h - 14, $w - 2, $h - 2, imagecolorallocate($im, 240, 240, 240));
}
if ($variant === 'private_dup') {
    // Minor top-right mark -> visually near-identical to base, owned privately by bob.
    imagefilledrectangle($im, $w - 10, 2, $w - 2, 10, imagecolorallocate($im, 15, 15, 15));
}
imagepng($im);
imagedestroy($im);
"""
    return subprocess.check_output(['php', '-r', php, variant, str(width), str(height)])


def promote_user(var_dir: Path, user_id: str, role: str) -> None:
    with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
        db.execute('UPDATE users SET role = ? WHERE id = ?', (role, user_id))
        db.commit()


def run_backfill(var_dir: Path, *args: str) -> tuple[int, dict]:
    env = dict(os.environ)
    for k in ('APP_STORAGE_AUTH_FILE', 'APP_GITHUB_AUTH_FILE', 'APP_MAIL_AUTH_FILE'):
        env.pop(k, None)
    res = subprocess.run(
        ['php', str(h.ROOT / 'bin/backfill-visual-index.php'), '--var', str(Path(var_dir).resolve()), *args],
        cwd=h.ROOT, env=env, capture_output=True, text=True,
    )
    return res.returncode, json.loads(res.stdout or res.stderr or '{}')


def main() -> None:
    red_png = make_scene_png('red')
    blue_png = make_scene_png('blue')
    base_png = make_scene_png('base')
    tweak_png = make_scene_png('tweak')
    priv_dup_png = make_scene_png('private_dup')

    with h.server(features={'trash': True, 'smart_albums': True, 'search': True, 'albums': True}) as (base, var_dir):
        alice = h.Client(base)
        bob = h.Client(base)
        admin = h.Client(base)
        guest = h.Client(base)

        alice_user = h.register(alice, 'wc_alice')
        bob_user = h.register(bob, 'wc_bob')
        admin_user = h.register(admin, 'wc_admin')
        promote_user(var_dir, admin_user['id'], 'admin')
        admin.session()
        guest.session()

        # 1. Upload images and confirm visual index extraction.
        st, up_red, _ = alice.upload(red_png, {'title': 'Red Canvas', 'visibility': 'public', 'deduplicate': 'false'}, filename='red.png')
        assert st == 201, up_red
        red_id = up_red['items'][0]['id']

        st, up_blue, _ = alice.upload(blue_png, {'title': 'Blue Canvas', 'visibility': 'public', 'deduplicate': 'false'}, filename='blue.png')
        assert st == 201, up_blue
        blue_id = up_blue['items'][0]['id']

        st, up_base, _ = alice.upload(base_png, {'title': 'Scene Base', 'visibility': 'public', 'deduplicate': 'false'}, filename='scene-base.png')
        assert st == 201, up_base
        base_id = up_base['items'][0]['id']

        st, up_tweak, _ = alice.upload(tweak_png, {'title': 'Scene Tweak', 'visibility': 'public', 'deduplicate': 'false'}, filename='scene-tweak.png')
        assert st == 201, up_tweak
        tweak_id = up_tweak['items'][0]['id']

        # Exact duplicate copy of base (must NOT appear as near-duplicate pair).
        st, up_exact, _ = alice.upload(base_png, {'title': 'Scene Exact Copy', 'visibility': 'public', 'deduplicate': 'false'}, filename='scene-exact.png')
        assert st == 201, up_exact
        exact_id = up_exact['items'][0]['id']

        # Private near-duplicate owned by bob (must NEVER leak in alice/guest /similar).
        st, up_bob_priv, _ = bob.upload(priv_dup_png, {'title': 'Bob Secret Near Dup', 'visibility': 'private', 'deduplicate': 'false'}, filename='bob-secret.png')
        assert st == 201, up_bob_priv
        bob_priv_id = up_bob_priv['items'][0]['id']

        # Verify DB visual columns populated automatically on upload.
        with sqlite3.connect(Path(var_dir) / 'gallery.sqlite') as db:
            row = db.execute(
                'SELECT dhash, dhash_b0, dhash_b1, dhash_b2, dhash_b3, dominant_color, color_hue, palette_json FROM images WHERE id = ?',
                (red_id,),
            ).fetchone()
            assert row is not None and len(row[0]) == 16, row
            assert all(isinstance(v, int) and 0 <= v <= 65535 for v in row[1:5]), row
            assert row[5].startswith('#') and len(row[5]) == 7, row
            palette = json.loads(row[7])
            assert isinstance(palette, list) and 1 <= len(palette) <= 5, palette

            # Clear visual columns on red_id to test backfill CLI.
            db.execute(
                'UPDATE images SET dhash=NULL, dhash_b0=NULL, dhash_b1=NULL, dhash_b2=NULL, dhash_b3=NULL, dominant_color=NULL, color_hue=NULL, palette_json=NULL WHERE id=?',
                (red_id,),
            )
            db.commit()

        rc, dry = run_backfill(var_dir, '--dry-run', '--limit=50')
        assert rc == 0 and dry['ok'] is True and dry['dry_run'] is True and dry['total_candidates'] == 1, dry
        rc, exe = run_backfill(var_dir, '--execute', '--limit=50')
        assert rc == 0 and exe['ok'] is True and exe['indexed'] == 1 and exe['writes_performed'] is True, exe
        rc, dry2 = run_backfill(var_dir, '--dry-run', '--limit=50')
        assert rc == 0 and dry2['total_candidates'] == 0, dry2

        # 2. color: search operator (named + hex + invalid 422).
        res_red, _ = req(guest, 'GET', '/api/search?type=images&q=color:red')
        red_ids = {item['id'] for item in res_red['items']}
        assert red_id in red_ids and blue_id not in red_ids, res_red

        res_blue, _ = req(guest, 'GET', '/api/search?type=images&q=color:blue')
        blue_ids = {item['id'] for item in res_blue['items']}
        assert blue_id in blue_ids and red_id not in blue_ids, res_blue

        res_hex, _ = req(guest, 'GET', '/api/search?type=images&q=color:%23dc282a')
        hex_ids = {item['id'] for item in res_hex['items']}
        assert red_id in hex_ids and blue_id not in hex_ids, res_hex

        req(guest, 'GET', '/api/search?type=images&q=color:notacolor', expected=422)

        # 3. Visual similarity & near-duplicates (ACL isolation + exclude exact sha256).
        sim_res, _ = req(alice, 'GET', f'/api/images/{base_id}/similar?threshold=10&limit=12')
        sim_ids = {item['id'] for item in sim_res['items']}
        assert tweak_id in sim_ids, f'Expected tweaked near-dup {tweak_id} in {sim_ids}'
        assert bob_priv_id not in sim_ids, 'Private image from another user leaked in /similar!'
        assert base_id not in sim_ids

        # Guest cannot query /similar on bob's private image.
        req(guest, 'GET', f'/api/images/{bob_priv_id}/similar', expected=404)

        # Personal near-duplicates exclude exact SHA-256 pairs.
        nd_user, _ = req(alice, 'GET', '/api/account/storage/near-duplicates?threshold=8')
        assert len(nd_user['groups']) >= 1, nd_user
        flat_group_ids = {item['id'] for g in nd_user['groups'] for item in g['items']}
        assert base_id in flat_group_ids and tweak_id in flat_group_ids, nd_user
        assert bob_priv_id not in flat_group_ids

        # Admin near-duplicates route is reachable (not intercepted by /api/manage/* 404).
        nd_admin, _ = req(admin, 'GET', '/api/manage/storage/near-duplicates?threshold=8')
        assert len(nd_admin['groups']) >= 1, nd_admin
        req(alice, 'GET', '/api/manage/storage/near-duplicates?threshold=8', expected=403)
        req(guest, 'GET', '/api/manage/storage/near-duplicates?threshold=8', expected=401)

        # 4. Favorites toggle, search, listing & cross-user privacy isolation.
        # Non-owner cannot favorite alice's image and never sees is_favorite field.
        other_view, _ = req(bob, 'GET', f'/api/images/{red_id}')
        assert 'is_favorite' not in other_view['image'], other_view
        guest_view, _ = req(guest, 'GET', f'/api/images/{red_id}')
        assert 'is_favorite' not in guest_view['image'], guest_view
        req(bob, 'POST', f'/api/images/{red_id}/favorite', {'favorite': True}, expected=404)
        req(guest, 'POST', f'/api/images/{red_id}/favorite', {'favorite': True}, expected=401)

        fav_on, _ = req(alice, 'POST', f'/api/images/{red_id}/favorite', {'favorite': True})
        assert fav_on['favorite'] is True and fav_on['image']['is_favorite'] is True, fav_on
        # Empty/no-param toggle flips true -> false -> true.
        fav_off, _ = req(alice, 'POST', f'/api/images/{red_id}/favorite', {})
        assert fav_off['favorite'] is False and fav_off['image']['is_favorite'] is False, fav_off
        fav_on2, _ = req(alice, 'POST', f'/api/images/{red_id}/favorite', {})
        assert fav_on2['favorite'] is True, fav_on2

        fav_list, _ = req(alice, 'GET', '/api/images?scope=mine&favorite=1')
        assert {i['id'] for i in fav_list['items']} == {red_id}, fav_list
        req(guest, 'GET', '/api/images?favorite=1', expected=422)

        fav_search, _ = req(alice, 'GET', '/api/search?type=images&scope=mine&q=favorite:1')
        assert {i['id'] for i in fav_search['items']} == {red_id}, fav_search
        bob_fav_search, _ = req(bob, 'GET', '/api/search?type=images&q=favorite:1')
        assert bob_fav_search['items'] == [], bob_fav_search
        guest_fav_search, _ = req(guest, 'GET', '/api/search?type=images&q=favorite:1')
        assert guest_fav_search['items'] == [], guest_fav_search

        # 5. Smart Albums CRUD + strict ACL isolation on public smart album.
        st, up_priv_red, _ = alice.upload(red_png, {'title': 'Alice Private Red', 'visibility': 'private', 'deduplicate': 'false'}, filename='priv-red.png')
        assert st == 201
        priv_red_id = up_priv_red['items'][0]['id']

        req(alice, 'POST', '/api/smart-albums', {'title': 'Bad Query', 'query_text': 'bogus_op:123', 'visibility': 'private'}, expected=422)
        created_sa, _ = req(alice, 'POST', '/api/smart-albums', {
            'title': 'Red Collection',
            'description': 'All red shots',
            'query_text': 'color:red',
            'sort': 'newest',
            'visibility': 'public',
        }, expected=201)
        sa_id = created_sa['smart_album']['id']

        # Owner sees both public red and private red in the smart album.
        owner_sa, _ = req(alice, 'GET', f'/api/smart-albums/{sa_id}')
        owner_sa_ids = {i['id'] for i in owner_sa['items']}
        assert {red_id, priv_red_id}.issubset(owner_sa_ids), owner_sa_ids

        # Guest & Bob see public red ONLY — NEVER private red!
        guest_sa, _ = req(guest, 'GET', f'/api/smart-albums/{sa_id}')
        guest_sa_ids = {i['id'] for i in guest_sa['items']}
        assert red_id in guest_sa_ids and priv_red_id not in guest_sa_ids, guest_sa_ids
        assert all('is_favorite' not in i for i in guest_sa['items'])

        # Smart album filtering favorite:1 never leaks owner's favorites to guests.
        fav_sa, _ = req(alice, 'POST', '/api/smart-albums', {
            'title': 'My Starred Public',
            'query_text': 'favorite:1',
            'visibility': 'public',
        }, expected=201)
        fav_sa_id = fav_sa['smart_album']['id']
        assert {i['id'] for i in req(alice, 'GET', f'/api/smart-albums/{fav_sa_id}')[0]['items']} == {red_id}
        assert req(guest, 'GET', f'/api/smart-albums/{fav_sa_id}')[0]['items'] == []

        # Non-owner cannot mutate or delete alice's smart album.
        req(bob, 'PATCH', f'/api/smart-albums/{sa_id}', {'title': 'Hijack'}, expected=404)
        req(bob, 'DELETE', f'/api/smart-albums/{sa_id}', expected=404)

        updated_sa, _ = req(alice, 'PATCH', f'/api/smart-albums/{sa_id}', {'title': 'Red Curated', 'visibility': 'private'})
        assert updated_sa['smart_album']['title'] == 'Red Curated'
        req(guest, 'GET', f'/api/smart-albums/{sa_id}', expected=404)

        req(alice, 'DELETE', f'/api/smart-albums/{sa_id}')
        req(alice, 'GET', f'/api/smart-albums/{sa_id}', expected=404)

        # 6. Manual Album Ordering & default_sort persistence.
        alb_res, _ = req(alice, 'POST', '/api/albums', {'title': 'Manual Order Album', 'visibility': 'public'}, expected=201)
        album_id = alb_res['album']['id']

        for img_id in (red_id, blue_id, base_id):
            req(alice, 'PATCH', f'/api/images/{img_id}', {'album_id': album_id})

        # Non-owner cannot reorder.
        req(bob, 'PATCH', f'/api/albums/{album_id}/order', {'image_ids': [base_id, red_id, blue_id], 'set_default_sort': True}, expected=404)
        # Foreign image ID rejected with 422.
        req(alice, 'PATCH', f'/api/albums/{album_id}/order', {'image_ids': [base_id, bob_priv_id]}, expected=422)

        desired = [base_id, red_id, blue_id]
        ord_res, _ = req(alice, 'PATCH', f'/api/albums/{album_id}/order', {'image_ids': desired, 'set_default_sort': True})
        assert ord_res['ok'] is True and ord_res['album']['default_sort'] == 'manual', ord_res

        # Without explicit sort -> follows album's default_sort ('manual').
        listed_default, _ = req(alice, 'GET', f'/api/images?album={album_id}')
        assert [i['id'] for i in listed_default['items'][:3]] == desired, listed_default
        assert listed_default['sort'] == 'manual'

        # With explicit sort=manual -> identical persisted order for guest too.
        listed_guest, _ = req(guest, 'GET', f'/api/images?album={album_id}&sort=manual')
        assert [i['id'] for i in listed_guest['items'][:3]] == desired, listed_guest

        # Update default_sort back via PATCH /api/albums/:id.
        alb_patch, _ = req(alice, 'PATCH', f'/api/albums/{album_id}', {'default_sort': 'title'})
        assert alb_patch['album']['default_sort'] == 'title'
        req(alice, 'PATCH', f'/api/albums/{album_id}', {'default_sort': 'invalid'}, expected=422)

    print(json.dumps({
        'ok': True,
        'visual_index_and_backfill': True,
        'color_search': True,
        'similar_and_near_duplicates': True,
        'favorites_privacy': True,
        'smart_albums_acl': True,
        'manual_album_order': True,
    }))


if __name__ == '__main__':
    main()
