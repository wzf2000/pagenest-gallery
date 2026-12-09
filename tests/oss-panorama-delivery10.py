#!/usr/bin/env python3
"""Origin-clean panorama fallback; synthetic local object transport only."""
from __future__ import annotations
import hashlib
import json
import sqlite3
import tempfile
import threading
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import integration as h
import importlib.util
spec=importlib.util.spec_from_file_location('delivery_fixture',Path(__file__).with_name('oss-delivery10.py'))
fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)
environment,request,Client=fixture.environment,fixture.request,fixture.Client

body=h.png()
reads=[]
class Objects(BaseHTTPRequestHandler):
    def do_GET(self):
        if not self.headers.get('Authorization','').startswith('OSS4-HMAC-SHA256 '):
            self.send_error(403);return
        reads.append(True);self.send_response(200);self.send_header('Content-Type','image/png');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
    def log_message(self,*args):pass

def main():
    server=ThreadingHTTPServer(('127.0.0.1',0),Objects);worker=threading.Thread(target=server.serve_forever,daemon=True);worker.start()
    try:
        profile={'driver':'oss','endpoint':'http://127.0.0.1:'+str(server.server_port),'region':'cn-test','bucket':'fixturebucket',
                 'access_key_id':'fixture-key','access_key_secret':'synthetic-secret-not-production','prefix':'gallery',
                 'path_style':True,'allow_http_loopback':True}
        descriptor={k:profile[k] for k in ['driver','endpoint','region','bucket','prefix','path_style']}
        pin=hashlib.sha256(json.dumps(descriptor,separators=(',',':')).encode()).hexdigest()
        with tempfile.TemporaryDirectory(prefix='oss-panorama10-')as temp,environment({'APP_MEDIA_DELIVERY':'oss-redirect','APP_MEDIA_URL_TTL':'60','APP_STORAGE_PROFILES':json.dumps({'fixture-http':profile})}):
            var=Path(temp)/'var'
            with h.server(var_dir=var)as(base,_):
                alice,guest=Client(base),Client(base);owner=h.register(alice,'panorama_owner');guest.session()
                image,_=h.successful_upload(alice,body,{'title':'Synthetic panorama','visibility':'private','is_panorama':'1'})
                dbfile=var/'gallery.sqlite'
                with sqlite3.connect(dbfile)as db:db.execute('UPDATE images SET storage_profile=?,storage_fingerprint=? WHERE id=?',('fixture-http',pin,image['id']))
                path='/media/'+image['id']+'/original'
                data,headers=request(alice,'GET',path,200);assert data==body and not headers.get('Location') and len(reads)==1
                assert not list((var/'remote-read').glob('*'))
                data,headers=request(guest,'GET',path,404);assert not headers.get('Location')and len(reads)==1
                with sqlite3.connect(dbfile)as db:db.execute("UPDATE images SET expires_at='2020-01-01T00:00:00Z' WHERE id=?",(image['id'],))
                data,headers=request(alice,'GET',path,404);assert not headers.get('Location')and len(reads)==1
                assert not list((var/'remote-read').glob('*'))
        report={'ok':True,'format':'panorama-origin-clean-delivery-v1','groups':3,'authorized_panorama_proxy_reads':1,
                'private_and_expired_denied_before_object_read':True,'temporary_files_remaining':0,'real_provider_requests':0,'production_changed':False}
        out=Path('/tmp/evidence/validation/cutover10/oss-panorama-report.json');out.parent.mkdir(parents=True,exist_ok=True);out.write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report))
    finally:server.shutdown();server.server_close();worker.join(timeout=3)
if __name__=='__main__':main()
