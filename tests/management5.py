#!/usr/bin/env python3
"""Focused staff, moderation, site policy and plain-page workflows (synthetic data)."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import subprocess
import tempfile

import integration as h

OUT = h.ROOT.parent / 'evidence/validation/phase5'
SCENARIOS = []


def req(client, method, path, body=None, expected=200, headers=None):
    status, data, result_headers = client.mutate(method, path, body, headers)
    assert status == expected, (method, path, status, data)
    return data, result_headers


def promote(var, username, role):
    with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
        db.execute('UPDATE users SET role=? WHERE username=?', (role, username))


def main():
    with h.server() as (base, var):
        admin, manager, user, outsider = (h.Client(base) for _ in range(4))
        h.register(admin, 'policy_admin')
        h.register(manager, 'policy_manager')
        h.register(user, 'policy_user')
        h.register(outsider, 'policy_other')
        promote(var, 'policy_admin', 'admin')
        promote(var, 'policy_manager', 'manager')
        admin.session()
        manager.session()
        user_id = user.session()['user']['id']
        manager_id = manager.session()['user']['id']
        admin_id = admin.session()['user']['id']
        req(user, 'GET', '/api/manage/overview', expected=403)
        req(manager, 'GET', '/api/manage/users', expected=403)
        req(manager, 'PATCH', '/api/manage/settings', {'moderate_uploads': True}, expected=403)
        assert req(manager, 'GET', '/api/manage/overview')[0]['totals']['users'] is None
        users = req(admin, 'GET', '/api/manage/users?q=policy_')[0]['items']
        assert len(users) == 4 and all('password_hash' not in x for x in users)
        req(admin, 'PATCH', '/api/manage/users/' + admin_id, {'role': 'user'}, expected=409)
        req(admin, 'PATCH', '/api/manage/users/' + admin_id, {'status': 'disabled'}, expected=409)
        req(admin, 'PATCH', '/api/manage/users/' + manager_id, {'role': 'manager', 'status': 'active'})
        role_probe = h.Client(base)
        h.register(role_probe, 'role_probe')
        probe_id = role_probe.session()['user']['id']
        req(admin, 'PATCH', '/api/manage/users/' + probe_id, {'role': 'manager'})
        assert role_probe.session()['user'] is None, 'Role changes must expire the old browser session'
        data, _ = req(role_probe, 'POST', '/api/auth/login', {'username': 'role_probe', 'password': 'Example-test-password#42'})
        role_probe.csrf = data['csrf']
        req(role_probe, 'GET', '/api/manage/overview')
        req(admin, 'PATCH', '/api/manage/users/' + probe_id, {'role': 'user'})
        assert role_probe.session()['user'] is None, 'Demotion must expire the browser session too'
        SCENARIOS.append('ordinary users are denied staff routes; managers cannot edit accounts/settings; role changes expire sessions and the last active administrator is retained')

        req(admin, 'PATCH', '/api/manage/settings', {'moderate_uploads': True})
        status, uploaded, _ = user.upload(h.png(), {'title': 'Awaiting review'})
        assert status == 201, uploaded
        image = uploaded['items'][0]
        assert image['moderation_status'] == 'pending'
        req(user, 'GET', '/api/images/' + image['id'])
        req(manager, 'GET', '/api/images/' + image['id'])
        req(manager, 'GET', '/media/' + image['id'] + '/thumb')
        req(outsider, 'GET', '/api/images/' + image['id'], expected=404)
        req(outsider, 'GET', '/media/' + image['id'] + '/original', expected=404)
        public = req(outsider, 'GET', '/api/images')[0]
        assert image['id'] not in {x['id'] for x in public['items']}
        listed = req(manager, 'GET', '/api/manage/images?status=pending&q=Awaiting')[0]
        assert image['id'] in {x['id'] for x in listed['items']}
        assert next(x for x in listed['items'] if x['id'] == image['id'])['url_viewer'] == '/image/' + image['id']
        req(manager, 'POST', '/api/manage/images/moderate', {'ids': [image['id'], 'f' * 20], 'action': 'approve'}, expected=404)
        assert req(user, 'GET', '/api/images/' + image['id'])[0]['image']['moderation_status'] == 'pending'
        req(manager, 'POST', '/api/manage/images/moderate', {'ids': [image['id']], 'action': 'approve'})
        req(outsider, 'GET', '/api/images/' + image['id'])
        req(outsider, 'GET', '/media/' + image['id'] + '/thumb')
        req(manager, 'POST', '/api/manage/images/moderate', {'ids': [image['id']], 'action': 'reject'})
        req(outsider, 'GET', '/api/images/' + image['id'], expected=404)
        req(outsider, 'GET', '/media/' + image['id'] + '/medium', expected=404)
        SCENARIOS.append('pending/rejected media deny ordinary non-owners; staff previews require management permission and batch moderation validates every ID atomically')

        req(admin, 'PATCH', '/api/manage/settings', {'watermark_path': '/etc/passwd'}, expected=422)
        req(admin, 'PATCH', '/api/manage/settings', {'watermark_enabled': True}, expected=422)
        req(admin, 'PATCH', '/api/manage/settings', {'uploads_per_minute': -1}, expected=422)
        req(admin, 'PATCH', '/api/manage/settings', {'moderate_uploads': False, 'uploads_per_minute': 1})
        status, _, _ = outsider.upload(h.png(), {'title': 'Limited upload'})
        assert status == 201
        status, body, headers = outsider.upload(h.png())
        assert status == 429 and headers.get('Retry-After'), body
        status, _, _ = user.upload(h.png())
        assert status == 429, 'Switching accounts on the same IP must not bypass the source quota'
        req(admin, 'PATCH', '/api/manage/settings', {'uploads_per_minute': 0})
        branding = {'name': '合成测试图库', 'home_title': '上传并整理', 'home_description': '本地测试文案', 'home_cta': '选择图片', 'home_mode': 'gallery', 'footer_text': '<b>纯文本页脚</b>'}
        changed = req(admin, 'PATCH', '/api/manage/settings', {'site': branding})[0]
        assert changed['settings']['site'] == branding
        public_site = req(outsider, 'GET', '/api/site')[0]['site']
        assert all(public_site[key] == value for key, value in branding.items())
        assert public_site['private'] is False and 'watermark_path' not in public_site
        req(manager, 'PATCH', '/api/manage/settings', {'site': {'name': 'Forbidden'}}, expected=403)
        req(admin, 'PATCH', '/api/manage/settings', {'site': {'private': False}}, expected=422)
        req(admin, 'PATCH', '/api/manage/settings', {'site': {'name': 'Changed', 'auth_background': '/bad'}}, expected=422)
        req(admin, 'PATCH', '/api/manage/settings', {'site': {'home_mode': 'arbitrary'}}, expected=422)
        req(admin, 'PATCH', '/api/manage/settings', {'site': {'name': ''}}, expected=422)
        req(admin, 'PATCH', '/api/manage/settings', {'site': {'name': 'bad\x00name'}}, expected=422)
        req(admin, 'PATCH', '/api/manage/settings', {'site': {'home_title': 'x' * 201}}, expected=422)
        assert req(admin, 'GET', '/api/manage/settings')[0]['settings']['site']['name'] == branding['name']
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            assert json.loads(db.execute("SELECT value FROM site_settings WHERE name='site.name'").fetchone()[0]) == branding['name']
        SCENARIOS.append('upload limits are atomic; administrator text branding reaches public site configuration while identity/privacy/paths remain immutable')

        text = 'Help\n\n<script>window.injected=true</script> & examples'
        page = req(admin, 'POST', '/api/manage/pages', {'slug': 'usage-help', 'title': 'Usage help', 'body': text, 'status': 'draft'}, 201)[0]['page']
        req(outsider, 'GET', '/api/pages/usage-help', expected=404)
        req(admin, 'PATCH', '/api/manage/pages/' + page['id'], {'status': 'published'})
        data = req(outsider, 'GET', '/api/pages/usage-help')[0]['page']
        assert data['body'] == text
        req(manager, 'POST', '/api/manage/pages', {'slug': 'no-access', 'title': 'No', 'body': 'No'}, expected=403)
        req(admin, 'POST', '/api/manage/pages', {'slug': '../bad', 'title': 'Bad'}, expected=422)
        req(admin, 'DELETE', '/api/manage/pages/' + page['id'])
        req(outsider, 'GET', '/api/pages/usage-help', expected=404)
        SCENARIOS.append('only published custom pages are exposed; content is returned as plain text and page writes require administrator')

        req(admin, 'POST', '/api/manage/ip-bans', {'ip': '203.0.113.44', 'reason': 'synthetic example', 'expires_at': '2099-01-01T00:00:00.000Z'}, 201)
        bans = req(admin, 'GET', '/api/manage/ip-bans')[0]['items']
        assert any(x['ip'] == '203.0.113.44' for x in bans)
        req(admin, 'POST', '/api/manage/ip-bans', {'ip': '127.0.0.1'}, expected=409)
        req(admin, 'POST', '/api/manage/ip-bans', {'ip': 'not-an-ip'}, expected=422)
        req(admin, 'DELETE', '/api/manage/ip-bans/203.0.113.44')
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("INSERT INTO ip_bans VALUES('127.0.0.1','runtime fixture',NULL,'2020-01-01T00:00:00Z')")
        req(outsider, 'GET', '/api/session', expected=403)
        with sqlite3.connect(Path(var) / 'gallery.sqlite') as db:
            db.execute("DELETE FROM ip_bans WHERE ip='127.0.0.1'")
        req(outsider, 'GET', '/api/session')
        req(admin, 'PATCH', '/api/manage/users/' + user_id, {'status': 'disabled'})
        assert user.session()['user'] is None
        user.session()
        req(user, 'POST', '/api/auth/login', {'username': 'policy_user', 'password': 'Example-test-password#42'}, expected=403)
        req(admin, 'PATCH', '/api/manage/users/' + user_id, {'status': 'active'})
        SCENARIOS.append('network rules validate IP/expiry and protect current administrator source; disabling account expires browser access')

    # The watermark unit fixture is generated locally and never uses original
    # production images. Original preservation is checked by media HTTP tests.
    with tempfile.TemporaryDirectory(prefix='gallery-watermark-test-') as temporary:
        script = r'''
require $argv[1].'/src/bootstrap.php';
$app=(new ReflectionClass(Gallery\App::class))->newInstanceWithoutConstructor();
$app->db=new PDO('sqlite::memory:'); $app->db->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE,PDO::FETCH_ASSOC);
$app->db->exec("CREATE TABLE site_settings(name TEXT PRIMARY KEY,value TEXT); CREATE TABLE users(id TEXT,role TEXT,status TEXT)");
$app->features=['watermarks'=>true]; $app->user=null;
$mark=imagecreatetruecolor(8,8); imagefill($mark,0,0,imagecolorallocate($mark,255,0,0)); imagepng($mark,$argv[2]);
$app->config=['policy'=>['watermark_enabled'=>true,'watermark_path'=>$argv[2],'watermark_opacity'=>100,'watermark_position'=>'center']];
$image=imagecreatetruecolor(64,64); imagefill($image,0,0,imagecolorallocate($image,0,0,255));
(new Gallery\MediaPolicy($app))->applyWatermark($image);
if((imagecolorat($image,32,32)&0xffffff)!==0xff0000 || (imagecolorat($image,0,0)&0xffffff)!==0x0000ff) exit(2);
$app->db->exec("CREATE TABLE rate_limits(bucket TEXT PRIMARY KEY,attempts INTEGER,window_start INTEGER); CREATE TABLE ip_bans(ip TEXT PRIMARY KEY,reason TEXT,expires_at TEXT,created_at TEXT)");
$app->db->exec("INSERT INTO users VALUES('alice','user','active'),('bob','user','active')");
$app->features=['upload_limits'=>true,'ip_bans'=>true];
$app->config=['max_batch'=>10,'policy'=>['uploads_per_minute'=>2]];
$_SERVER['REMOTE_ADDR']='192.0.2.1'; $app->user=['id'=>'alice'];
$policy=new Gallery\MediaPolicy($app); $policy->beforeUpload(2);
$app->user=['id'=>'bob'];
try { $policy->beforeUpload(1); exit(3); } catch (Gallery\HttpError $e) { if($e->status!==429) exit(4); }
$_SERVER['REMOTE_ADDR']='192.0.2.2'; $app->user=['id'=>'alice'];
$before=(int)$app->db->query('SELECT COUNT(*) FROM rate_limits')->fetchColumn();
try { $policy->beforeUpload(1); exit(5); } catch (Gallery\HttpError $e) { if($e->status!==429) exit(6); }
if((int)$app->db->query('SELECT COUNT(*) FROM rate_limits')->fetchColumn()!==$before) exit(7);
$app->db->exec("INSERT INTO ip_bans VALUES('192.0.2.2','fixture',NULL,'2020-01-01T00:00:00Z')");
try { $policy->checkRequest(); exit(8); } catch (Gallery\HttpError $e) { if($e->status!==403) exit(9); }
echo 'watermark and policy ok';
'''
        result = subprocess.run(['php', '-r', script, str(h.ROOT), str(Path(temporary) / 'mark.png')], capture_output=True, text=True)
        assert result.returncode == 0 and result.stdout == 'watermark and policy ok', result
    SCENARIOS.append('synthetic watermark targets overlay pixels; independent IP/account limits roll back partial reservations and active IP rules deny requests')


if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    report = {'command': 'python3 tests/management5.py', 'synthetic_data_only': True}
    try:
        main()
        report.update(ok=True, scenarios=SCENARIOS, cleanup='owned PHP server and temporary SQLite/media/session/watermark fixtures removed')
        print('PASS: ' + str(len(SCENARIOS)) + ' focused management/policy workflows')
    except BaseException as error:
        report.update(ok=False, scenarios=SCENARIOS, error=repr(error))
        raise
    finally:
        (OUT / 'management-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
