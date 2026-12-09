#!/usr/bin/env python3
"""Opt-in live OSS smoke test. Read a credential profile from stdin, never a file/argv.

Creates only its own random codex-gallery-test prefix and synthetic objects.
It never lists a bucket, reads pre-existing objects, or changes a bucket ACL.
"""
from __future__ import annotations
import contextlib
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import integration as h

@contextlib.contextmanager
def environment(values):
    original={key:os.environ.get(key) for key in values}
    os.environ.update(values)
    try:yield
    finally:
        for key,value in original.items():
            if value is None:os.environ.pop(key,None)
            else:os.environ[key]=value

def req(client,method,path,body=None,expected=200):
    status,data,headers=client.mutate(method,path,body)
    if status!=expected:raise RuntimeError('Application request failed with status '+str(status))
    return data,headers

def signed_heads(profile,keys):
    result=subprocess.run(['php',str(h.ROOT/'tests/storage-cloud.php')],input=json.dumps({'profile':profile,'keys':keys}),capture_output=True,text=True)
    if result.returncode:raise RuntimeError('Signed object HEAD verification failed')
    return json.loads(result.stdout)['objects']

def object_url(profile,key):
    endpoint=urllib.parse.urlparse(profile['endpoint'])
    host=profile['bucket']+'.'+endpoint.netloc
    path='/'+urllib.parse.quote(profile['prefix']+'/'+key,safe='/')
    return urllib.parse.urlunparse(('https',host,path,'','',''))

def main():
    report={'ok':False,'real_cloud_tested':True,'synthetic_data_only':True,'existing_objects_accessed':False,'bucket_listing_performed':False,'bucket_configuration_changed':False,'checks':[]}
    stage='profile validation'
    profile=json.loads(sys.stdin.read(64*1024))
    if profile.get('driver')!='oss':raise RuntimeError('Live smoke fixture currently requires OSS')
    profile['prefix']='codex-gallery-test/'+secrets.token_hex(12)
    report['test_prefix']=profile['prefix']
    profile['path_style']=False;profile['allow_http_loopback']=False
    if urllib.parse.urlparse(profile['endpoint']).scheme!='https':raise RuntimeError('Live smoke requires HTTPS')
    owned_keys=[]
    try:
      with tempfile.TemporaryDirectory(prefix='gallery-live-object-') as temporary:
        data=Path(temporary)/'var'
        env={'APP_VAR_DIR':str(data),'APP_STORAGE_DRIVER':'oss','APP_STORAGE_PROFILE':'live-smoke','APP_STORAGE_PROFILES':json.dumps({'live-smoke':profile})}
        with environment(env),h.server(var_dir=data,site_private=False) as (base,_):
          owner=h.Client(base);image=None
          try:
            stage='isolated owner registration';h.register(owner,'cloud_smoke_'+secrets.token_hex(3))
            stage='private parent creation';album,_=req(owner,'POST','/api/albums',{'title':'Synthetic OSS verification','visibility':'private'},201)
            stage='real OSS original and derivative PUT';image,_=h.successful_upload(owner,h.png(),{'title':'Synthetic cloud verification','album_id':album['album']['id'],'visibility':'private'})
            with sqlite3.connect(data/'gallery.sqlite') as db:
              row=db.execute('SELECT original_path,thumb_path,medium_path,storage_profile FROM images WHERE id=?',(image['id'],)).fetchone()
            if row is None or row[3]!='live-smoke':raise RuntimeError('Image storage profile mismatch')
            owned_keys=list(row[:3]);report['checks'].append('Original and two derivatives uploaded to real OSS under a new random test prefix')
            stage='real OSS signed GET and HEAD'
            payload,_=req(owner,'GET','/media/'+image['id']+'/original')
            if payload!=h.png():raise RuntimeError('Original bytes mismatch')
            _,headers=req(owner,'HEAD','/media/'+image['id']+'/original')
            if int(headers['Content-Length'])!=len(h.png()):raise RuntimeError('Original size mismatch')
            req(owner,'GET','/media/'+image['id']+'/thumb')
            report['checks'].append('Signed real-object GET and HEAD preserve original bytes and serve a generated derivative')
            stage='private media and direct object ACL'
            guest=h.Client(base);req(guest,'GET','/media/'+image['id']+'/original',expected=404)
            opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
            for key in owned_keys:
              try:
                with opener.open(urllib.request.Request(object_url(profile,key),method='GET'),timeout=20) as response:
                  if response.status<400:raise RuntimeError('Synthetic object is publicly readable')
              except urllib.error.HTTPError as error:
                if error.code!=403:raise RuntimeError('Unexpected unauthenticated object response status '+str(error.code))
            report['checks'].append('Application ACL rejects other viewers and all three objects reject unauthenticated direct access')
            stage='real OSS DELETE';req(owner,'DELETE','/api/images/'+image['id'],{})
            image=None
            if any(item['exists'] for item in signed_heads(profile,owned_keys)):raise RuntimeError('Synthetic object cleanup incomplete')
            report['checks'].append('Deleting the synthetic image removes all three real OSS objects, verified with signed HEAD')
          finally:
            for journal in (data/'storage-journal').glob('*.json'):
              try:
                record=json.loads(journal.read_text())
                if record.get('profile')=='live-smoke':owned_keys.extend(record.get('keys',[]))
              except BaseException:pass
            owned_keys=list(dict.fromkeys(owned_keys))
            if image is not None:
              try:req(owner,'DELETE','/api/images/'+image['id'],{})
              except BaseException:pass
            cleanup=subprocess.run(['php',str(h.ROOT/'bin/storage-cleanup.php'),'30'],capture_output=True,text=True)
            if cleanup.returncode:report['cleanup_warning']=True
            if owned_keys:
              try:report['owned_objects_removed']=not any(item['exists'] for item in signed_heads(profile,owned_keys))
              except BaseException:report['owned_objects_removed']=False
        report['temporary_application_data_removed']=True
      report['ok']=True
    except BaseException as error:
      report['failed_stage']=stage;report['error_type']=type(error).__name__
    finally:
      out=h.ROOT.parent/'evidence/validation/phase5/storage';out.mkdir(parents=True,exist_ok=True)
      (out/'cloud-report.json').write_text(json.dumps(report,indent=2)+'\n')
      print(json.dumps(report))
    return 0 if report['ok'] and report.get('owned_objects_removed') else 1

if __name__=='__main__':sys.exit(main())
