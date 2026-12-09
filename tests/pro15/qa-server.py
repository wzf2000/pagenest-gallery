#!/usr/bin/env python3
"""Owned loopback-only Pro fixture controller; never reads production configuration."""
from pathlib import Path
import argparse,hashlib,json,os,shutil,signal,socket,sqlite3,subprocess,time,urllib.request
p=argparse.ArgumentParser();p.add_argument('action',choices=['start','status','stop']);p.add_argument('--root',default='/tmp/img-wzf-pro15');p.add_argument('--work',default='/tmp/pro15-qa');p.add_argument('--port',type=int,default=18815);p.add_argument('--images',type=int,default=240);a=p.parse_args()
os.umask(0o077)
root=Path(a.root);work=Path(a.work);runtime=work/'runtime';state=work/'server.json';auth=work/'captcha-fixture.json'
assert root.is_absolute()and str(root).startswith('/tmp/img-wzf-pro15')and root.resolve()==root and not root.is_symlink()and(root/'schema').is_dir()
assert work.is_absolute()and str(work).startswith('/tmp/pro15-')and work.resolve()==work and not work.is_symlink()
assert a.port==18815 and 120<=a.images<=500
base='http://127.0.0.1:'+str(a.port);php=os.environ.get('PHP_BIN') or shutil.which('php') or 'php'
blocked=['curl_init','curl_exec','curl_multi_exec','fsockopen','pfsockopen','stream_socket_client','mail']
ini=['-d','disable_functions='+','.join(blocked),'-d','allow_url_fopen=0']
def clean_env():
 e={k:v for k,v in os.environ.items()if not k.startswith('APP_')and k.lower()not in ['http_proxy','https_proxy','all_proxy']}
 e.update(NO_PROXY='*',no_proxy='*',APP_VAR_DIR=str(runtime),APP_BASE_URL=base,APP_SITE_PRIVATE='1',APP_HOME_MODE='gallery',APP_REQUIRE_EMAIL_CONFIRMATION='0',APP_STORAGE_DRIVER='local',APP_STORAGE_PROFILE='local',APP_STORAGE_AUTH_FILE='',APP_STORAGE_PROFILES='{}',APP_GITHUB_AUTH_FILE='',APP_MAIL_AUTH_FILE='',APP_CAPTCHA_AUTH_FILE=str(auth),APP_MEDIA_ORIGINS='{}',APP_MEDIA_DELIVERY='proxy',APP_FEATURES=json.dumps({'github_login':False,'remote_uploads':False,'video_uploads':False,'guest_uploads':False}))
 return e
if a.action=='start':
 assert(root/'src/bootstrap.php').is_file()and(root/'tests/ux12-fixture.php').is_file()
 work.mkdir(parents=True,exist_ok=True);work.chmod(0o700);assert not state.exists(),'Existing state: inspect or stop it first'
 with socket.socket()as probe:probe.bind(('127.0.0.1',a.port))
 if not auth.exists():
  with auth.open('x')as f:json.dump({'provider':'turnstile','site_key':'pro15-fixture-public-key','secret':'pro15-only-placeholder-not-a-real-provider-secret','timeout':1},f)
  auth.chmod(0o600)
 else:assert auth.is_file()and not auth.is_symlink()and auth.stat().st_mode&0o077==0
 if not(runtime/'fixture.json').exists():
  assert not(runtime/'gallery.sqlite').exists()
  subprocess.run([php,*ini,'-d','memory_limit=384M',str(root/'tests/ux12-fixture.php'),'--root',str(root),'--runtime',str(runtime),'--images='+str(a.images)],env=clean_env(),check=True,capture_output=True)
  f=json.loads((runtime/'fixture.json').read_text());db=sqlite3.connect(runtime/'gallery.sqlite');db.row_factory=sqlite3.Row
  ident=lambda n:hashlib.sha256(('synthetic-ux12-album-'+str(n)).encode()).hexdigest()[:20]
  keep={ident(n)for n in [0,1,2,3,4,52,53,54]};drop=[r['id']for r in db.execute('SELECT id FROM albums')if r['id']not in keep]
  with db:
   for index,old_id in enumerate(drop):db.execute('UPDATE images SET album_id=? WHERE album_id=?',(ident(1+index%4),old_id))
   for old_id in drop:db.execute('DELETE FROM albums WHERE id=?',(old_id,))
   for row in db.execute('SELECT id FROM albums').fetchall():
    candidate=db.execute('SELECT id FROM images WHERE album_id=? ORDER BY created_at DESC LIMIT 1',(row['id'],)).fetchone();db.execute('UPDATE albums SET cover_image_id=? WHERE id=?',(candidate['id']if candidate else None,row['id']))
   db.execute('UPDATE users SET username=?,email=?,role=?,display_name=? WHERE id=?',('pro15_admin','pro15-admin@example.invalid','admin','Pro 合成管理员',f['user_id']))
   db.execute('UPDATE users SET username=?,email=?,display_name=? WHERE id=?',('pro15_member','pro15-member@example.invalid','Pro 合成普通用户',f['other_user_id']))
   manager=dict(db.execute('SELECT * FROM users WHERE id=?',(f['other_user_id'],)).fetchone());manager_id=hashlib.sha256(b'synthetic-pro15-manager').hexdigest()[:20]
   manager.update(id=manager_id,username='pro15_manager',email='pro15-manager@example.invalid',role='manager',display_name='Pro 合成内容管理员');cols=list(manager);db.execute('INSERT INTO users('+','.join(cols)+') VALUES('+','.join('?'for _ in cols)+')',[manager[c]for c in cols])
   pending_ids=[row['id']for row in db.execute('SELECT id FROM images WHERE album_id=? ORDER BY created_at DESC,id DESC LIMIT 25',(f['primary_album_id'],))];assert len(pending_ids)==25
   db.execute("UPDATE images SET moderation_status='approved'")
   for index,image_id in enumerate(pending_ids,1):db.execute("UPDATE images SET moderation_status='pending',title=? WHERE id=?",('Pro15 Review '+str(index).zfill(2),image_id))
  assert db.execute("SELECT COUNT(*) FROM images WHERE moderation_status='pending'").fetchone()[0]==25
  assert db.execute('PRAGMA integrity_check').fetchone()[0]=='ok';assert db.execute('SELECT COUNT(*) FROM albums').fetchone()[0]==8
  assert db.execute('SELECT COUNT(*) FROM users').fetchone()[0]==3;assert not db.execute('PRAGMA foreign_key_check').fetchall();db.close()
  f.update(format='pro15-synthetic-fixture-v1',username='pro15_admin',albums=8,manager_user_id=manager_id,manager_username='pro15_manager',member_username='pro15_member',admin_role='admin',pending_ids=pending_ids,pending_count=25,do_not_delete_seeded_images=True,setup_environment='loopback local storage; fake CAPTCHA configured but server outbound transports disabled',accounts={'admin':{'id':f['user_id'],'username':'pro15_admin','role':'admin'},'member':{'id':f['other_user_id'],'username':'pro15_member','role':'user'},'manager':{'id':manager_id,'username':'pro15_manager','role':'manager'}})
  (runtime/'fixture.json').write_text(json.dumps(f,ensure_ascii=False,indent=2)+'\n');(runtime/'fixture.json').chmod(0o600)
 check=json.loads(subprocess.run([php,*ini,'-r','echo json_encode(["curl_init"=>function_exists("curl_init"),"socket"=>function_exists("stream_socket_client"),"mail"=>function_exists("mail"),"url_fopen"=>(bool)ini_get("allow_url_fopen")]);'],env=clean_env(),check=True,capture_output=True,text=True).stdout)
 assert not any(check.values()),'Temporary outbound guard failed'
 with(work/'server.log').open('ab',buffering=0)as log:
  server=subprocess.Popen([php,*ini,'-d','upload_max_filesize=16M','-d','post_max_size=64M','-d','memory_limit=384M','-S','127.0.0.1:'+str(a.port),'-t','public','public/router.php'],cwd=root,env=clean_env(),stdout=log,stderr=log,start_new_session=True)
 meta={'format':'pro15-local-service-v1','pid':server.pid,'pgid':os.getpgid(server.pid),'uid':os.getuid(),'root':str(root),'runtime':str(runtime),'port':a.port,'base':base,'started_at':time.time(),'blocked_outbound_functions':blocked,'allow_url_fopen':False,'fake_captcha_only':True};state.write_text(json.dumps(meta,indent=2)+'\n');state.chmod(0o600)
 opener=urllib.request.build_opener(urllib.request.ProxyHandler({}));ready=False
 for _ in range(100):
  if server.poll()is not None:break
  try:
   with opener.open(base+'/api/health',timeout=1)as r:ready=r.status==200
   if ready:break
  except Exception:pass
  time.sleep(.05)
 assert ready,'Loopback service failed; inspect private server.log'
 print(json.dumps({'ok':True,'base':base,'fixture':str(runtime/'fixture.json'),'images':a.images,'albums':8,'fake_users':3,'pid':server.pid,'root':str(root),'backend_outbound_blocked':True,'production_or_cloud_used':False}))
else:
 assert state.is_file()and not state.is_symlink()and state.stat().st_mode&0o077==0
 s=json.loads(state.read_text());assert s['port']==a.port and s['root']==str(root)and s['runtime']==str(runtime)and s['format']=='pro15-local-service-v1'
 proc=Path('/proc')/str(s['pid']);active=proc.exists()
 if active:
  cmd=(proc/'cmdline').read_bytes();cwd=Path(os.readlink(proc/'cwd'));env=dict(x.split(b'=',1)for x in(proc/'environ').read_bytes().split(b'\0')if b'='in x)
  assert proc.stat().st_uid==s['uid']and cwd==Path(s['root'])and ('127.0.0.1:'+str(s['port'])).encode()in cmd and env.get(b'APP_VAR_DIR')==s['runtime'].encode()and b'disable_functions='+','.join(blocked).encode()in cmd,'Process identity or egress guard changed: refuse'
 if a.action=='stop':
  if active:
   os.killpg(s['pgid'],signal.SIGTERM)
   for _ in range(100):
    if not proc.exists()or(proc/'stat').read_text().split()[2]=='Z':break
    time.sleep(.03)
  state.rename(work/'server-stopped.json')
 print(json.dumps({'ok':True,'action':a.action,'was_active':active,'only_owned_service_touched':True,'production_or_cloud_used':False,'backend_outbound_blocked':True}))
