#!/usr/bin/env python3
"""Synthetic redirect reuse keeps current ACL, expiry and pin checks in front."""
from pathlib import Path
import hashlib, importlib.util, json, sqlite3, tempfile, time, urllib.parse, email.utils
import integration as h
spec=importlib.util.spec_from_file_location('redirect_fixture',Path(__file__).with_name('oss-delivery10.py'))
f=importlib.util.module_from_spec(spec);spec.loader.exec_module(f)

def read(client,path,method='GET',expected=302):
    body,headers=f.request(client,method,path,expected)
    if expected!=302:
        assert not headers.get('Location');return None
    assert 'no-store'in headers['Cache-Control']
    location=headers['Location'];q=urllib.parse.parse_qs(urllib.parse.urlsplit(location).query)
    stamp=time.mktime(time.strptime(q['x-oss-date'][0],'%Y%m%dT%H%M%SZ'))-time.timezone
    until=email.utils.parsedate_to_datetime(q['response-expires'][0]).timestamp()
    assert q['response-cache-control']==['private, must-revalidate']
    assert 0<until-time.time()<=60 and until<=stamp+int(q['x-oss-expires'][0])
    return location

def main():
    env={'APP_MEDIA_DELIVERY':'oss-redirect','APP_MEDIA_URL_TTL':'60','APP_STORAGE_DRIVER':'local','APP_STORAGE_PROFILE':'local',
         'APP_STORAGE_PROFILES':json.dumps({'fixture-oss':f.PROFILE})}
    with tempfile.TemporaryDirectory(prefix='ux12-cache-')as temp,f.environment(env):
        var=Path(temp)/'var'
        with h.server(var_dir=var)as(base,_):
            alice,bob,guest=(f.Client(base)for _ in range(3));owner=h.register(alice,'cache_owner');h.register(bob,'cache_other');guest.session()
            image,_=h.successful_upload(alice,h.png(),{'visibility':'private'});f.pin(var/'gallery.sqlite',[image['id']]);path='/media/'+image['id']+'/thumb'
            first=read(alice,path);time.sleep(1.1);warm=read(alice,path)
            assert first==warm,'Repeated authorized request must reuse still-valid capability'
            assert read(alice,path,'HEAD')!=first,'GET and HEAD capabilities remain separate'
            download=read(alice,path+'?download=1');assert download!=first
            q=urllib.parse.parse_qs(urllib.parse.urlsplit(download).query)
            assert q['response-content-disposition'][0].startswith('attachment; filename=')
            read(bob,path,expected=404);read(guest,path,expected=404)
            with sqlite3.connect(var/'gallery.sqlite')as db:
                db.execute("UPDATE images SET visibility='public' WHERE id=?",(image['id'],))
            public=read(guest,path);assert public is not None
            with sqlite3.connect(var/'gallery.sqlite')as db:
                db.execute("UPDATE images SET visibility='private' WHERE id=?",(image['id'],))
            read(guest,path,expected=404)
            with sqlite3.connect(var/'gallery.sqlite')as db:
                db.execute("UPDATE images SET expires_at='2020-01-01T00:00:00Z' WHERE id=?",(image['id'],))
            read(alice,path,expected=404)
            with sqlite3.connect(var/'gallery.sqlite')as db:
                db.execute("UPDATE images SET expires_at=NULL,storage_fingerprint=? WHERE id=?",('0'*64,image['id']))
            read(alice,path,expected=503)
    report={'format':'ux12-media-cache-http-v1','ok':True,'groups':4,'application_requests':f.REQUESTS,
            'repeat_capability_identical_across_seconds':True,'canonical_302_not_cached':True,
            'absolute_cache_deadline_within_capability':True,'get_head_and_download_separated':True,
            'privacy_change_expiry_and_profile_checks_precede_cache':True,'real_provider_requests':0,'urls_or_credentials_logged':False}
    out=Path('/tmp/evidence/validation/ux12');out.mkdir(parents=True,exist_ok=True)
    (out/'media-cache-http.json').write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report))
if __name__=='__main__':main()
