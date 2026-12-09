#!/usr/bin/env python3
"""Read-only resizing protocol fixtures; no fake processing or provider IO."""
from pathlib import Path
import datetime as dt,email.utils,hashlib,importlib.util,json,sqlite3,tempfile,time,urllib.parse
import integration as h
spec=importlib.util.spec_from_file_location('redirect_fixture',Path(__file__).with_name('oss-delivery10.py'))
f=importlib.util.module_from_spec(spec);spec.loader.exec_module(f)

def read(client,path,method='GET',expected=302):
    body,headers=f.request(client,method,path,expected)
    if expected!=302:
        assert not headers.get('Location')
        if expected==405:assert headers.get('Allow')=='GET'
        return body,None
    assert 'no-store'in headers['Cache-Control']and'private'in headers['Cache-Control']
    url=headers['Location'];q=urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
    stamp=dt.datetime.strptime(q['x-oss-date'][0],'%Y%m%dT%H%M%SZ').replace(tzinfo=dt.timezone.utc).timestamp()
    deadline=email.utils.parsedate_to_datetime(q['response-expires'][0]).timestamp()
    assert 0<deadline-time.time()<=60 and deadline<=stamp+int(q['x-oss-expires'][0])
    assert q['response-cache-control']==['private, must-revalidate']
    return url,q

def main():
    groups=[]
    env={'APP_MEDIA_DELIVERY':'oss-redirect','APP_MEDIA_URL_TTL':'60','APP_STORAGE_DRIVER':'local','APP_STORAGE_PROFILE':'local',
         'APP_STORAGE_PROFILES':json.dumps({'fixture-oss':f.PROFILE})}
    with tempfile.TemporaryDirectory(prefix='ux12-preview-')as temp,f.environment(env):
        var=Path(temp)/'var'
        with h.server(var_dir=var)as(base,_):
            owner,guest=f.Client(base),f.Client(base);h.register(owner,'preview_owner');guest.session()
            image,_=h.successful_upload(owner,h.png(),{'visibility':'private'});local,_=h.successful_upload(owner,h.png())
            database=var/'gallery.sqlite';f.pin(database,[image['id']]);medium='/media/'+image['id']+'/medium'
            seen=[]
            for width in [320,480,768,1024]:
                url,q=read(owner,medium+'?preview_width='+str(width));seen.append(url)
                assert q['x-oss-process']==['image/resize,w_'+str(width)+',limit_1/format,webp/quality,Q_85']
                warm,_=read(owner,medium+'?preview_width='+str(width));assert warm==url
                read(owner,medium+'?preview_width='+str(width),'HEAD',expected=405)
            assert len(set(seen))==4
            fixed,q=read(owner,medium+'?preview_width=320&preview_format=png&preview_quality=100&x-oss-process=image%2Frotate%2C90')
            assert fixed==seen[0] and q['x-oss-process']==['image/resize,w_320,limit_1/format,webp/quality,Q_85']
            _,plain_head=read(owner,medium,'HEAD');assert'x-oss-process'not in plain_head
            _,download_head=read(owner,medium+'?download=1&preview_width=320','HEAD');assert'x-oss-process'not in download_head
            groups.append('Only four fixed GET sizes are signed; processed HEAD honestly returns405, ordinary/download HEAD still redirect normally')
            for value in ['160','2048','0','-1','320.0','0320','320/rotate,90','image/resize,w_320','']:
                read(owner,medium+'?preview_width='+urllib.parse.quote(value,safe=''),expected=422)
            read(owner,medium+'?preview_width[]=320',expected=422)
            read(guest,medium+'?preview_width=arbitrary',expected=404)
            groups.append('Malformed width and processor strings fail closed after current image ACL, without revealing a signed URL')
            for variant in ['original','thumb']:
                _,q=read(owner,'/media/'+image['id']+'/'+variant+'?preview_width=320');assert'x-oss-process'not in q
            _,q=read(owner,medium+'?download=1&preview_width=arbitrary');assert'x-oss-process'not in q and q['response-content-disposition'][0].startswith('attachment; filename=')
            for mime in ['image/gif','video/mp4']:
                with sqlite3.connect(database)as db:db.execute('UPDATE images SET mime=? WHERE id=?',(mime,image['id']))
                _,q=read(owner,medium+'?preview_width=320');assert'x-oss-process'not in q
            with sqlite3.connect(database)as db:db.execute("UPDATE images SET mime='image/png' WHERE id=?",(image['id'],))
            baseline,_=read(owner,'/media/'+local['id']+'/medium',expected=200)
            data,q=read(owner,'/media/'+local['id']+'/medium?preview_width=320',expected=200)
            assert q is None and data==baseline
            groups.append('Originals, small thumbs, downloads, GIF/video and local files preserve their existing unprocessed behavior')
            with sqlite3.connect(database)as db:db.execute("UPDATE images SET expires_at='2020-01-01T00:00:00Z' WHERE id=?",(image['id'],))
            read(owner,medium+'?preview_width=320',expected=404)
            with sqlite3.connect(database)as db:db.execute('UPDATE images SET expires_at=NULL,storage_fingerprint=? WHERE id=?',('0'*64,image['id']))
            read(owner,medium+'?preview_width=320',expected=503)
            groups.append('Expired content and changed pinned storage still fail before transformed capabilities can be minted')
    report={'format':'ux12-preview-width-http-v1','ok':True,'groups':len(groups),'scope':groups,'application_requests':f.REQUESTS,
            'real_provider_requests':0,'processing_output_or_speed_simulated':False,'production_changed':False,'signed_urls_or_credentials_logged':False}
    out=Path('/tmp/evidence/validation/ux12');out.mkdir(parents=True,exist_ok=True)
    (out/'preview-width-http.json').write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report))
if __name__=='__main__':main()
