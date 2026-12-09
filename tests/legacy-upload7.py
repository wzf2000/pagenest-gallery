#!/usr/bin/env python3
"""Synthetic legacy upload/guest ownership workflows; no external cloud or source data."""
from __future__ import annotations
import base64
import datetime
import http.cookiejar
import json
from pathlib import Path
import sqlite3
import subprocess
import urllib.parse
import urllib.request
import integration as h

OUT = Path('/tmp/evidence/validation/phase7')
GROUPS = []

def req(client, method, path, body=None, expected=200, headers=None):
    status, data, returned = client.mutate(method,path,body,headers)
    assert status == expected, (method,path,status,data)
    return data, returned

def key(client):
    return req(client,'POST','/api/keys',{'name':'Legacy synthetic'},201)[0]['key']

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*_args,**_kwargs): return None

def main():
    run = subprocess.run(['php','tests/legacy-upload-source.php'],cwd=h.ROOT,capture_output=True,text=True)
    assert run.returncode == 0, run.stdout + run.stderr
    unit=json.loads(run.stdout);assert unit['ok'] and unit['network_requests']==0
    GROUPS.append('Trusted public-URL source preserves bytes through the ordinary pipeline; callback failures atomically roll back rows/files and invalid MIME reclaims staging')
    png=h.png();encoded=base64.b64encode(png).decode()
    with h.server() as (base,var):
        owner,api,guest=h.Client(base),h.Client(base),h.Client(base)
        h.register(owner,'legacy_owner');token=key(owner);headers={'Authorization':'Bearer '+token}
        status,result,_=api.upload(png,{'title':'Multipart compatibility'},file_field='source',path='/api/1/upload',headers=headers)
        assert status==200 and result['status_txt']=='OK' and result['image']['delete_url'] is None
        result,_=req(api,'POST','/api/1/upload',{'source':encoded,'name':'Legacy aliases','privacy':'private_but_link','nsfw':'1','expiration':'3600'},headers=headers)
        image=result['image'];assert image['title']=='Legacy aliases' and image['width']==32
        with sqlite3.connect(Path(var)/'gallery.sqlite') as db:
            row=db.execute('SELECT visibility,sensitive,expires_at FROM images WHERE id=?',(image['id'],)).fetchone()
        assert row[0]=='unlisted' and row[1]==1 and row[2] is not None
        imgbb,_=req(api,'POST','/api/1/upload',{'image':encoded,'name':'Imgbb alias'},headers=headers)
        assert imgbb['status']==200 and 'data' in imgbb and 'image' not in imgbb
        text,returned=req(api,'POST','/api/1/upload',{'source':'\n'+encoded[:20]+'\n'+encoded[20:],'format':'txt'},headers=headers)
        assert isinstance(text,bytes) and text.decode().startswith(base+'/media/') and returned.get_content_type()=='text/plain'
        redirect=h.Client(base);redirect.opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
        _,returned=req(redirect,'POST','/api/1/upload',{'source':encoded,'format':'redirect'},303,headers)
        assert returned['Location'].startswith(base+'/image/')
        bad,_=req(guest,'POST','/api/1/upload',{'source':encoded},401)
        assert bad['status_txt']=='ERROR'
        req(api,'GET','/api/1/upload',expected=405,headers=headers)
        for fields in [{'source':encoded,'format':'html'},{'source':encoded,'image':encoded},{'source':encoded,'width':'100'},
                       {'source':encoded,'expiration':'-1'},{'source':encoded,'expiration':'3600','expires_in':'1d'}]:
            req(api,'POST','/api/1/upload',fields,422,headers)
        GROUPS.append('v1 multipart/Base64/image alias, title/privacy/nsfw/expiration, JSON/text/redirect and precise key/method/format failures preserve existing account ownership')
        for url in ['http://127.0.0.1/a.png','http://169.254.169.254/latest','http://[::ffff:127.0.0.1]/x','https://secret:password@example.test/a.png','file:///etc/passwd']:
            data,_=req(api,'POST','/api/1/upload',{'source':url},422,headers)
            assert url not in json.dumps(data) and 'password@example' not in json.dumps(data)
        with sqlite3.connect(Path(var)/'gallery.sqlite') as db:
            before=db.execute('SELECT COUNT(*) FROM images').fetchone()[0]
        req(api,'POST','/api/1/upload',{'source':'https://fixture.example.test/a.png','visibility':'invalid'},422,headers)
        with sqlite3.connect(Path(var)/'gallery.sqlite') as db:assert db.execute('SELECT COUNT(*) FROM images').fetchone()[0]==before
        assert not list((Path(var)/'incoming').glob('remote-*'))
        GROUPS.append('URL compatibility reuses destination pinning and bounded public-web fetch policy; unsafe URL/metadata cannot create rows or leave incoming files')

        with sqlite3.connect(Path(var)/'gallery.sqlite') as db:
            db.execute('INSERT INTO site_settings(name,value) VALUES(?,?)',('moderate_uploads','true'))
        moderated,_=req(api,'POST','/api/1/upload',{'source':encoded},headers=headers)
        assert 'url' not in moderated['image'] and 'url' not in moderated['image']['image']
        text,_=req(api,'POST','/api/1/upload',{'source':encoded,'format':'txt'},headers=headers)
        assert text.decode().startswith(base+'/image/')
        with sqlite3.connect(Path(var)/'gallery.sqlite') as db:
            assert db.execute('SELECT moderation_status FROM images WHERE id=?',(text.decode().rsplit('/',1)[1],)).fetchone()==('pending',)
            db.execute("DELETE FROM site_settings WHERE name='moderate_uploads'")
        browser,_=req(owner,'POST','/json',{'action':'upload','source':encoded,'title':'Browser account compatibility'})
        assert browser['image']['delete_url'] is None
        req(owner,'POST','/json',{'action':'delete','id':browser['image']['id']})

        guest.session()
        req(guest,'POST','/json',{'action':'upload','source':encoded},403,{'X-CSRF-Token':'bad'})
        first,_=req(guest,'POST','/json',{'action':'upload','source':encoded,'type':'file','title':'Guest first'})
        guest_key=first['guest_key'];first_image=first['image'];delete_url=first_image['delete_url']
        assert len(guest_key)==64 and delete_url.startswith(base+'/image/'+first_image['id']+'/delete/')
        with sqlite3.connect(Path(var)/'gallery.sqlite') as db:
            value=db.execute('SELECT guest_key_hash FROM legacy_guest_uploads WHERE image_id=?',(first_image['id'],)).fetchone()[0]
            assert value!=guest_key and len(value)==64
        recovered=h.Client(base);recovered.session()
        data,_=req(recovered,'POST','/json',{'action':'list','guest_key':guest_key})
        assert len(data['images'])==1 and data['images'][0]['id']==first_image['id'] and data['images'][0]['delete_url'] is None
        outsider=h.Client(base);outsider.session()
        req(outsider,'POST','/json',{'action':'list'},404)
        req(outsider,'POST','/json',{'action':'list','guest_key':'a'*64},404)
        second,_=req(recovered,'POST','/json',{'action':'upload','source':encoded,'guest_key':guest_key})
        assert 'guest_key' not in second
        data,_=req(guest,'GET','/api/images/'+first_image['id'])
        assert 'delete_url' not in data['image'] and 'delete_hash' not in data['image']
        req(outsider,'POST','/json',{'action':'delete','id':second['image']['id'],'guest_key':'b'*64},404)
        req(recovered,'POST','/json',{'action':'delete','id':image['id'],'guest_key':guest_key},404)
        req(recovered,'POST','/json',{'action':'delete','id':second['image']['id'],'guest_key':guest_key})
        req(guest,'GET','/api/images/'+second['image']['id'],expected=404)
        GROUPS.append('Guest keys persist only as hashes, recover only their own anonymous uploads and never expose deletion secrets in listings or claim account-owned files')

        path=urllib.parse.urlsplit(delete_url).path
        body,returned=req(guest,'GET',path)
        assert b'csrf' in body and returned['Referrer-Policy']=='no-referrer'
        req(guest,'HEAD',path)
        req(guest,'GET','/api/images/'+first_image['id'])
        req(guest,'GET',path)
        req(guest,'POST',path,{},403,{'X-CSRF-Token':'bad'})
        req(guest,'GET','/api/images/'+first_image['id'])
        body,_=req(guest,'POST',path,{})
        assert '图片已删除'.encode() in body
        req(guest,'GET','/api/images/'+first_image['id'],expected=404)
        req(guest,'GET',path,expected=404)
        with sqlite3.connect(Path(var)/'gallery.sqlite') as db:
            assert db.execute('SELECT COUNT(*) FROM legacy_guest_uploads').fetchone()[0]==0
            assert db.execute('SELECT COUNT(*) FROM storage_cleanup').fetchone()[0]==0
        normal,_=h.successful_upload(guest,png)
        # A standard upload's one-time token also works at the server confirmation page.
        status,new,_=guest.upload(png);assert status==201
        media=new['items'][0];delete_token=new['delete_tokens'][media['id']]
        req(guest,'POST','/image/'+media['id']+'/delete/'+delete_token,{})
        GROUPS.append('Guest deletion links GET/HEAD only confirm; CSRF POST removes exact media via durable cleanup, cascades guest ownership and rejects token replay')
    for features in [{'api_v1':False},{'uploads':False},{'remote_uploads':False}]:
        with h.server(features=features) as (base,_):
            owner=h.Client(base);h.register(owner,'legacy_disabled');token=key(owner)
            fields={'source':'http://127.0.0.1/no.png'} if features.get('remote_uploads') is False else {'source':encoded}
            req(owner,'POST','/api/1/upload',fields,403,{'Authorization':'Bearer '+token})
    with h.server(site_private=True) as (base,_):
        guest=h.Client(base);guest.session()
        req(guest,'POST','/json',{'action':'upload','source':encoded},401)
    with h.server(features={'guest_uploads':False}) as (base,_):
        guest=h.Client(base);guest.session()
        req(guest,'POST','/json',{'action':'upload','source':encoded},403)
    GROUPS.append('Private-site and disabled API/upload/remote/guest modules remain enforced for the compatibility entry points')

if __name__=='__main__':
    OUT.mkdir(parents=True,exist_ok=True)
    report={'format':'legacy-upload7-v1','synthetic_data_only':True,'external_network_requests':0,'groups':GROUPS}
    try:
        main();report.update(ok=True,group_count=len(GROUPS),cleanup='owned services and synthetic runtime removed')
        print('PASS: '+str(len(GROUPS))+' focused legacy upload groups')
    except BaseException as error:
        report.update(ok=False,error=repr(error));raise
    finally:(OUT/'legacy-upload-report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
