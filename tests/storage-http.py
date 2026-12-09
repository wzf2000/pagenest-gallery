#!/usr/bin/env python3
"""Full upload/media ACL workflows using synthetic objects and a local OSS fixture."""
from __future__ import annotations
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading
import integration as h

spec = importlib.util.spec_from_file_location('object_fixture', Path(__file__).with_name('storage-lifecycle.py'))
fixture = importlib.util.module_from_spec(spec); spec.loader.exec_module(fixture)

@contextlib.contextmanager
def environment(values):
    original = {key:os.environ.get(key) for key in values}
    os.environ.update(values)
    try: yield
    finally:
        for key,value in original.items():
            if value is None: os.environ.pop(key,None)
            else: os.environ[key]=value

def req(client, method, path, body=None, expected=200):
    status,data,headers=client.mutate(method,path,body)
    assert status==expected,(method,path,status,data)
    return data,headers

def main():
    checks=[]
    with tempfile.TemporaryDirectory(prefix='gallery-object-http-') as temporary:
        data=Path(temporary)/'var'
        fixture.OBJECTS.clear(); fixture.REQUESTS.clear(); fixture.FAIL_PUT=0; fixture.FAIL_DELETE=0
        server=fixture.ThreadingHTTPServer(('127.0.0.1',0),fixture.Handler)
        thread=threading.Thread(target=server.serve_forever,daemon=True); thread.start()
        profile={'driver':'oss','endpoint':f'http://127.0.0.1:{server.server_port}','region':'cn-fixture-1','bucket':'fixture-bucket','access_key_id':'fixture-id','access_key_secret':'fixture-secret','prefix':'private-media','allow_http_loopback':True,'path_style':True}
        env={'APP_STORAGE_DRIVER':'oss','APP_STORAGE_PROFILE':'fixture','APP_STORAGE_PROFILES':json.dumps({'fixture':profile})}
        try:
            with environment(env),h.server(var_dir=data) as (base,_):
                alice=h.Client(base); h.register(alice,'storage_alice'); guest=h.Client(base); guest.session()
                image=h.png()
                public,_=h.successful_upload(alice,image,{'title':'Object storage public'})
                private,_=h.successful_upload(alice,image,{'visibility':'private'})
                album,_=req(alice,'POST','/api/albums',{'title':'Private parent','visibility':'private'},201)
                inherited,_=h.successful_upload(alice,image,{'album_id':album['album']['id']})
                assert len(fixture.OBJECTS)==9 and not list((data/'media').rglob('*.png'))
                assert not any(k in public for k in ['storage_profile','storage_fingerprint','original_path','access_key_secret'])
                checks.append('browser multipart uploads store original and both derivatives remotely with safe image JSON')
                assert req(guest,'GET','/media/'+public['id']+'/original')[0]==image
                assert req(alice,'GET','/media/'+private['id']+'/original')[0]==image
                for item in [private,inherited]:
                    before=len(fixture.REQUESTS); req(guest,'GET','/media/'+item['id']+'/original',expected=404)
                    assert len(fixture.REQUESTS)==before
                _,headers=req(guest,'HEAD','/media/'+public['id']+'/original')
                assert int(headers['Content-Length'])==len(image)
                assert not list((data/'remote-read').iterdir())
                checks.append('media GET/HEAD pass through item and parent ACL before any remote request')
                before=len(fixture.OBJECTS); fixture.FAIL_PUT=1
                status,body,_=alice.upload(image)
                assert status==502,(status,body)
                assert len(fixture.OBJECTS)==before and not list((data/'media').rglob('*.png'))
                listing,_=req(alice,'GET','/api/images?scope=mine'); assert listing['total']==3
                checks.append('failed remote PUT rolls back the upload row, objects and local staging')
                req(alice,'DELETE','/api/images/'+private['id'],{})
                assert len(fixture.OBJECTS)==6
                checks.append('owner deletion removes all three remote variants using cleanup queue')
            # Retain old profile while switching new uploads back to local.
            env['APP_STORAGE_DRIVER']='local';env['APP_STORAGE_PROFILE']='local'
            with environment(env),h.server(var_dir=data) as (base,_):
                alice=h.Client(base); alice.session()
                login,_=req(alice,'POST','/api/auth/login',{'username':'storage_alice','password':'Example-test-password#42'});alice.csrf=login['csrf']
                assert req(alice,'GET','/media/'+public['id']+'/original')[0]==image
                local,_=h.successful_upload(alice,image,{'title':'Local after switch'})
                assert len(fixture.OBJECTS)==6 and len(list((data/'media').rglob('*.png')))==3
                checks.append('switching active storage retains readable historical objects and stores new uploads locally')
        finally:
            server.shutdown();server.server_close();thread.join(timeout=3)
    out=h.ROOT.parent/'evidence/validation/phase5/storage';out.mkdir(parents=True,exist_ok=True)
    (out/'http-report.json').write_text(json.dumps({'ok':True,'checks':checks,'real_cloud_tested':False,'synthetic_data_only':True,'cleanup':'Owned PHP/object-fixture services and temporary SQLite/media removed'},indent=2)+'\n')
    print('PASS:',len(checks),'object-backed HTTP workflow groups')

if __name__=='__main__':main()
