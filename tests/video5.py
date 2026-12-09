#!/usr/bin/env python3
"""Bounded video/image-format workflows with synthetic media and isolated stores."""
from __future__ import annotations
import base64
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import struct
import subprocess
import tempfile
import threading
import integration as h

OUT=h.ROOT.parent/'evidence/validation/phase5'
SCENARIOS=[]

def req(client,method,path,body=None,expected=200,headers=None):
    status,data,returned=client.mutate(method,path,body,headers)
    assert status==expected,(method,path,status,data)
    return data,returned

def upload(client,content,name,fields=None,expected=201,path='/api/images',source='files[]'):
    status,data,_=client.upload(content,fields,filename=name,path=path,file_field=source)
    assert status==expected,(name,status,data)
    return data

def dims(data):
    assert data.startswith(b'\x89PNG\r\n\x1a\n')
    return struct.unpack('>II',data[16:24])

@contextlib.contextmanager
def environment(values):
    previous={key:os.environ.get(key) for key in values};os.environ.update(values)
    try:yield
    finally:
      for key,value in previous.items():
        if value is None:os.environ.pop(key,None)
        else:os.environ[key]=value

def fixtures(root):
    for ext,codec in [('mp4','libx264'),('mov','libx264'),('webm','libvpx-vp9')]:
        command=['/usr/bin/ffmpeg','-hide_banner','-loglevel','error','-nostdin','-f','lavfi','-i','color=c=blue:s=320x180:r=5:d=1','-an','-c:v',codec,'-threads','1','-pix_fmt','yuv420p']
        if ext in ('mp4','mov'):command+=['-movflags','+faststart']
        else:command+=['-deadline','realtime','-cpu-used','8']
        subprocess.run(command+['-y',str(root/('blue.'+ext))],check=True,timeout=15,capture_output=True)
    subprocess.run(['/usr/bin/ffmpeg','-hide_banner','-loglevel','error','-nostdin','-f','lavfi','-i','color=c=blue:s=1920x1080:r=1:d=1','-an','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-movflags','+faststart','-y',str(root/'large.mp4')],check=True,timeout=15,capture_output=True)
    subprocess.run(['/usr/bin/ffmpeg','-hide_banner','-loglevel','error','-nostdin','-display_rotation:v:0','90','-i',str(root/'blue.mp4'),'-c','copy','-y',str(root/'rotate.mp4')],check=True,timeout=10,capture_output=True)
    bmp=subprocess.run(['php','-r','$im=imagecreatetruecolor(32,24);imagefill($im,0,0,imagecolorallocate($im,0,80,240));imagebmp($im);'],check=True,capture_output=True).stdout
    (root/'blue.bmp').write_bytes(bmp)
    # A valid two-frame GIF; original bytes must remain animated and unchanged.
    gif=base64.b64decode('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7')
    frame=gif[19:-1];(root/'two.gif').write_bytes(gif[:-1]+frame+b';')

def external_dref_video(data):
    target=b'http://127.0.0.1:9/must-not-be-requested\x00'
    containers={b'moov',b'trak',b'mdia',b'minf',b'dinf'}
    def walk(blob):
        out=bytearray();offset=0
        while offset<len(blob):
            if offset+8>len(blob):raise AssertionError('Bad fixture atom')
            size,kind=struct.unpack('>I4s',blob[offset:offset+8]);payload=blob[offset+8:offset+size]
            if kind in containers:payload=walk(payload)
            elif kind==b'dref':payload=payload[:8]+struct.pack('>I4sI',12+len(target),b'url ',0)+target
            out+=struct.pack('>I4s',8+len(payload),kind)+payload;offset+=size
        return bytes(out)
    return walk(data)

def main():
  with tempfile.TemporaryDirectory(prefix='gallery-video-fixture-') as temporary:
    root=Path(temporary);fixtures(root)
    with h.server() as (base,var):
      owner=h.Client(base);h.register(owner,'video_owner');guest=h.Client(base);guest.session()
      videos=[]
      for ext,mime in [('mp4','video/mp4'),('mov','video/quicktime'),('webm','video/webm')]:
        source=(root/('blue.'+ext)).read_bytes();item=upload(owner,source,'blue.'+ext)['items'][0]
        assert item['mime']==mime and item['extension']==ext and (item['width'],item['height'])==(320,180)
        assert req(owner,'GET','/media/'+item['id']+'/original')[0]==source
        partial,range_headers=req(owner,'GET','/media/'+item['id']+'/original',expected=206,headers={'Range':'bytes=0-15'})
        assert partial==source[:16] and range_headers['Content-Range']=='bytes 0-15/'+str(len(source))
        assert range_headers.get_content_type()==mime and int(range_headers['Content-Length'])==16
        _,headers=req(owner,'HEAD','/media/'+item['id']+'/original');assert headers.get_content_type()==mime and int(headers['Content-Length'])==len(source)
        assert dims(req(owner,'GET','/media/'+item['id']+'/medium')[0])==(320,180)
        assert dims(req(owner,'GET','/media/'+item['id']+'/thumb')[0])==(320,180)
        videos.append(item)
      SCENARIOS.append('MP4/MOV/WebM retain original bytes/MIME, support byte-range playback, and decode to PNG posters')
      large=upload(owner,(root/'large.mp4').read_bytes(),'large.mp4')['items'][0]
      assert (large['width'],large['height'])==(1920,1080)
      assert dims(req(owner,'GET','/media/'+large['id']+'/medium')[0])==(1280,720)
      assert dims(req(owner,'GET','/media/'+large['id']+'/thumb')[0])==(320,180)
      rotate=upload(owner,(root/'rotate.mp4').read_bytes(),'rotate.mp4')['items'][0]
      assert (rotate['width'],rotate['height'])==(180,320)
      assert dims(req(owner,'GET','/media/'+rotate['id']+'/medium')[0])==(180,320)
      SCENARIOS.append('large and rotated source dimensions are separate from bounded decoded poster dimensions')
      album,_=req(owner,'POST','/api/albums',{'title':'Private video','visibility':'private'},201)
      secret=upload(owner,(root/'blue.mp4').read_bytes(),'secret.mp4',{'album_id':album['album']['id']})['items'][0]
      for variant in ['original','thumb','medium']:req(guest,'GET','/media/'+secret['id']+'/'+variant,expected=404)
      bad=external_dref_video((root/'blue.mp4').read_bytes())
      for content,name in [(b'not video','fake.mp4'),(b'#EXTM3U\nhttp://127.0.0.1:9/secret\n','playlist.mp4'),(bad,'external.mp4')]:upload(owner,content,name,expected=415)
      with sqlite3.connect(Path(var)/'gallery.sqlite') as db:assert db.execute('SELECT COUNT(*) FROM images').fetchone()[0]==6
      assert not list((Path(var)/'video-work').glob('*'))
      SCENARIOS.append('private parent ACL applies to video variants; malformed, playlist and external-reference inputs leave no media row or working files')
      key,_=req(owner,'POST','/api/keys',{'name':'video fixture'},201)
      encoded=base64.b64encode((root/'blue.mp4').read_bytes()).decode()
      api=h.Client(base)
      status,data,_=api.mutate('POST','/api/1/upload',{'source':encoded},headers={'Authorization':'Bearer '+key['key']});assert status==415
      result=upload(api,(root/'blue.mp4').read_bytes(),'api.mp4',{'key':key['key']},expected=200,path='/api/1/upload',source='source');assert result['image']['mime']=='video/mp4'
      bmp=upload(owner,(root/'blue.bmp').read_bytes(),'image.bmp')['items'][0];assert bmp['mime']=='image/bmp' and bmp['extension']=='bmp'
      assert req(owner,'GET','/media/'+bmp['id']+'/original')[0]==(root/'blue.bmp').read_bytes()
      gif=upload(owner,(root/'two.gif').read_bytes(),'animated.gif')['items'][0]
      assert req(owner,'GET','/media/'+gif['id']+'/original')[0]==(root/'two.gif').read_bytes()
      SCENARIOS.append('multipart API supports videos, Base64 remains image-only, BMP decodes, and animated GIF original bytes remain intact')
    with h.server(features={'video_uploads':False}) as (base,_):
      owner=h.Client(base);h.register(owner,'video_off');upload(owner,(root/'blue.mp4').read_bytes(),'disabled.mp4',expected=403)
      upload(owner,(root/'blue.bmp').read_bytes(),'still-image.bmp')
    SCENARIOS.append('disabling video uploads rejects video while ordinary image uploads continue')
    spec=importlib.util.spec_from_file_location('object_fixture',h.ROOT/'tests/storage-lifecycle.py');fixture=importlib.util.module_from_spec(spec);spec.loader.exec_module(fixture)
    fixture.OBJECTS.clear();fixture.REQUESTS.clear();server=fixture.ThreadingHTTPServer(('127.0.0.1',0),fixture.Handler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    try:
      profile={'driver':'oss','endpoint':f'http://127.0.0.1:{server.server_port}','region':'cn-fixture-1','bucket':'fixture-bucket','access_key_id':'fixture-id','access_key_secret':'fixture-secret','prefix':'video-fixture','allow_http_loopback':True,'path_style':True}
      env={'APP_STORAGE_DRIVER':'oss','APP_STORAGE_PROFILE':'video-fixture','APP_STORAGE_PROFILES':json.dumps({'video-fixture':profile})}
      with environment(env),h.server() as (base,var):
        owner=h.Client(base);h.register(owner,'video_objects');guest=h.Client(base);guest.session()
        source=(root/'blue.webm').read_bytes();video=upload(owner,source,'stored.webm',{'visibility':'private'})['items'][0]
        assert len(fixture.OBJECTS)==3 and not list((Path(var)/'media').rglob('*.*'))
        assert req(owner,'GET','/media/'+video['id']+'/original')[0]==source
        partial,_=req(owner,'GET','/media/'+video['id']+'/original',expected=206,headers={'Range':'bytes=0-15'});assert partial==source[:16]
        req(guest,'GET','/media/'+video['id']+'/original',expected=404)
        req(owner,'DELETE','/api/images/'+video['id'],{});assert not fixture.OBJECTS
      SCENARIOS.append('video original and PNG posters use object storage and retain media ACL and deletion behavior')
    finally:server.shutdown();server.server_close();thread.join(timeout=3)

if __name__=='__main__':
  OUT.mkdir(parents=True,exist_ok=True)
  report={'synthetic_data_only':True,'real_cloud_tested':False,'scope':'focused MP4/MOV/WebM + BMP/GIF workflows, not all codecs/formats/loads'}
  try:main();report.update(ok=True,scenarios=SCENARIOS);print('PASS:',len(SCENARIOS),'video/image-format workflow groups')
  except BaseException as error:report.update(ok=False,scenarios=SCENARIOS,error=repr(error));raise
  finally:(OUT/'video-report.json').write_text(json.dumps(report,indent=2)+'\n')
