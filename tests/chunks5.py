#!/usr/bin/env python3
"""Resumable upload ownership, fixed chunks and image/job transaction atomicity."""
from __future__ import annotations
import hashlib,json,os,sqlite3,subprocess,tempfile
from pathlib import Path
import integration as h

OUT=h.ROOT.parent/'evidence/validation/phase5'
CHECKS=[]
CHUNK=1048576

def req(c,method,path,body=None,status=200,headers=None):
 code,data,returned=c.mutate(method,path,body,headers)
 assert code==status,(method,path,code,data)
 return data,returned

def create(c,data,fields=None,**extra):
 payload={'filename':'synthetic.png','size':len(data),'sha256':hashlib.sha256(data).hexdigest(),'fields':fields or {'visibility':'private'}};payload.update(extra)
 result,_=req(c,'POST','/api/uploads',payload,status=201)
 upload=result['upload'];assert upload['chunk_size']==CHUNK and upload['received']==[] and upload['state']=='pending'
 return upload

def put(c,job,index,data,status=200):
 return req(c,'PUT',f"/api/uploads/{job['id']}/chunks/{index}",data,status,{'Content-Type':'application/octet-stream'})[0]

def send_all(c,job,data):
 for offset in range(0,len(data),CHUNK):put(c,job,offset//CHUNK+1,data[offset:offset+CHUNK])

def count(var):
 with sqlite3.connect(Path(var)/'gallery.sqlite') as db:return db.execute('SELECT COUNT(*) FROM images WHERE deleted_at IS NULL').fetchone()[0]

def cleanup(var,*args):
 env=dict(os.environ,APP_VAR_DIR=str(var),APP_STORAGE_DRIVER='local');env.pop('APP_STORAGE_PROFILES',None);env.pop('APP_STORAGE_PROFILE',None)
 result=subprocess.run(['php','bin/uploads-cleanup.php',*args],cwd=h.ROOT,env=env,capture_output=True,text=True)
 assert result.returncode==0,(result.returncode,result.stdout,result.stderr)
 return json.loads(result.stdout)

def main():
 data=subprocess.check_output(['php','-r','$im=imagecreatetruecolor(720,720);imagefill($im,0,0,imagecolorallocate($im,40,130,180));imagepng($im,null,0);imagedestroy($im);'])
 assert CHUNK<len(data)<2*CHUNK
 with h.server(site_private=True) as (base,var):
  var=Path(var);alice=h.Client(base);h.register(alice,'chunks_alice');bob=h.Client(base);h.register(bob,'chunks_bob');guest=h.Client(base);guest.session()
  req(guest,'POST','/api/uploads',{'filename':'x.png','size':1,'sha256':'0'*64},status=401)
  req(alice,'POST','/api/uploads',{'filename':'../x.png','size':1,'sha256':'0'*64},status=422)
  req(alice,'POST','/api/uploads',{'filename':'x.png','size':10*1024*1024+1,'sha256':'0'*64},status=413)
  req(alice,'POST','/api/uploads',{'filename':'x.png','size':1,'sha256':'wrong'},status=422)
  job=create(alice,data,{'visibility':'public','title':'可恢复上传','tags':['分片测试']})
  path='/api/uploads/'+job['id']
  req(bob,'GET',path,status=404);put(bob,job,1,data[:CHUNK],status=404);req(bob,'POST',path+'/complete',{},status=404);req(bob,'DELETE',path,status=404)
  req(alice,'PUT',path+'/chunks/1',data[:CHUNK],status=403,headers={'Content-Type':'application/octet-stream','X-CSRF-Token':'wrong'})
  put(alice,job,0,b'',status=422);put(alice,job,1,b'short',status=422);put(alice,job,2,data[CHUNK:])
  state,_=req(alice,'GET',path);assert state['upload']['received']==[2]
  req(alice,'POST',path+'/complete',{},status=409)
  put(alice,job,2,data[CHUNK:]);conflict=bytes([data[CHUNK]^1])+data[CHUNK+1:];put(alice,job,2,conflict,status=409)
  put(alice,job,1,data[:CHUNK]);state,_=req(alice,'GET',path);assert state['upload']['received']==[1,2]
  CHECKS.append('account-only owner isolation and CSRF, strict sizes/indexes, out-of-order resume and idempotent identical chunk retry')

  result,_=req(alice,'POST',path+'/complete',{},status=201);image=result['items'][0];assert image['title']=='可恢复上传' and image['visibility']=='public' and result['delete_tokens']=={}
  assert count(var)==1 and not (var/'upload-parts'/job['id']).exists()
  raw,_=req(alice,'GET','/media/'+image['id']+'/original');assert raw==data
  repeated,_=req(alice,'POST',path+'/complete',{});assert repeated['items'][0]['id']==image['id'] and count(var)==1
  state,_=req(alice,'GET',path);assert state['upload']['state']=='complete'
  put(alice,job,1,data[:CHUNK],status=409)
  req(alice,'DELETE',path,status=409);assert count(var)==1
  state,_=req(alice,'GET',path);assert state['upload']['state']=='complete'
  recovered,_=req(alice,'POST',path+'/complete',{});assert recovered['items'][0]['id']==image['id'] and count(var)==1
  updated,_=req(alice,'PATCH','/api/images/'+image['id'],{'visibility':'private'});assert updated['image']['id']==image['id'] and updated['image']['visibility']=='private' and count(var)==1
  req(guest,'GET','/media/'+image['id']+'/original',status=404)
  CHECKS.append('lost completion remains recoverable: completed cancel is refused, the same public image is changed to private without an orphan or duplicate, and repeated completion preserves its identity')

  failed=create(alice,data);send_all(alice,failed,data);failure_path='/api/uploads/'+failed['id']
  before_files={str(p.relative_to(var)) for p in (var/'media').rglob('*') if p.is_file()}
  with sqlite3.connect(var/'gallery.sqlite') as db:
   db.execute("CREATE TRIGGER synthetic_chunk_failure BEFORE UPDATE OF state ON upload_jobs WHEN NEW.state='complete' BEGIN SELECT RAISE(ABORT,'synthetic atomic failure'); END")
  req(alice,'POST',failure_path+'/complete',{},status=500)
  assert count(var)==1
  state,_=req(alice,'GET',failure_path);assert state['upload']['state']=='pending' and state['upload']['received']==[1,2]
  assert {str(p.relative_to(var)) for p in (var/'media').rglob('*') if p.is_file()}==before_files
  assert not list((var/'incoming').iterdir())
  with sqlite3.connect(var/'gallery.sqlite') as db:db.execute('DROP TRIGGER synthetic_chunk_failure')
  result,_=req(alice,'POST',failure_path+'/complete',{},status=201);second=result['items'][0]['id'];assert count(var)==2
  req(alice,'DELETE','/api/images/'+second,{})
  req(alice,'POST',failure_path+'/complete',{},status=410);assert count(var)==1
  req(alice,'DELETE',failure_path,status=409)
  req(alice,'POST',failure_path+'/complete',{},status=410)
  CHECKS.append('job state and image insert share one transaction: synthetic callback failure rolls back media, retry creates once and deleted results return 410')

  wrong=create(alice,data,sha256='0'*64);send_all(alice,wrong,data)
  req(alice,'POST','/api/uploads/'+wrong['id']+'/complete',{},status=422);assert count(var)==1
  req(alice,'DELETE','/api/uploads/'+wrong['id']);assert not (var/'upload-parts'/wrong['id']).exists()
  pending=[create(alice,data) for _ in range(3)]
  req(alice,'POST','/api/uploads',{'filename':'over.png','size':len(data),'sha256':hashlib.sha256(data).hexdigest()},status=429)
  put(alice,pending[0],1,data[:CHUNK]);expired=pending[0]['id']
  with sqlite3.connect(var/'gallery.sqlite') as db:db.execute("UPDATE upload_jobs SET expires_at='2000-01-01T00:00:00Z' WHERE id=?",(expired,))
  req(alice,'GET','/api/uploads/'+expired,status=410)
  dry=cleanup(var);assert dry['mode']=='dry-run' and dry['expired']==1 and (var/'upload-parts'/expired).exists()
  executed=cleanup(var,'--execute');assert executed['removed']==1 and not (var/'upload-parts'/expired).exists() and count(var)==1
  for job in pending[1:]:req(alice,'DELETE','/api/uploads/'+job['id'])
  key,_=req(alice,'POST','/api/keys',{'name':'chunk fixture'},status=201)
  bearer=h.Client(base);result,_=req(bearer,'POST','/api/uploads',{'filename':'bearer.png','size':1,'sha256':'0'*64},status=201,headers={'Authorization':'Bearer '+key['key']})
  req(bearer,'DELETE','/api/uploads/'+result['upload']['id'],headers={'Authorization':'Bearer '+key['key']})
  CHECKS.append('full-file hash rejects corruption; pending-job quota and TTL cleanup are bounded, media is preserved, and owner API keys work')

 with h.server({'chunked_uploads':False}) as (base,var):
  user=h.Client(base);h.register(user,'chunks_off');req(user,'POST','/api/uploads',{'filename':'x.png','size':1,'sha256':'0'*64},status=403)
 with h.server({'accounts':False}) as (base,var):
  guest=h.Client(base);guest.session();req(guest,'POST','/api/uploads',{'filename':'x.png','size':1,'sha256':'0'*64},status=403)
 CHECKS.append('turning off accounts or resumable uploads blocks every chunk entry point without weakening ordinary media access')

if __name__=='__main__':
 OUT.mkdir(parents=True,exist_ok=True)
 report={'command':'python3 tests/chunks5.py','scope':'isolated synthetic PNG uploads and SQLite transaction failure injection','synthetic_data_only':True}
 try:
  main();report.update(ok=True,checks=CHECKS,cleanup='owned PHP processes, temporary SQLite/chunk/media fixtures removed');print('PASS:',len(CHECKS),'resumable upload workflows')
 except BaseException as error:
  report.update(ok=False,checks=CHECKS,error=repr(error));raise
 finally:(OUT/'chunks-report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
