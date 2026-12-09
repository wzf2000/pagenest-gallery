#!/usr/bin/env python3
"""Portable offline file import; no production paths, credentials or network services."""
from __future__ import annotations
import hashlib,json,os,sqlite3,subprocess,tempfile
from pathlib import Path
import integration as h

OUT=h.ROOT.parent/'evidence/validation/phase5'
CHECKS=[]
USER='import_owner';OWNER='a'*20;OTHER='b'*20;ALBUM='c'*20;FOREIGN='d'*20

def fixture(var):
 var.mkdir()
 subprocess.run(['php','-r','require $argv[1]."/src/bootstrap.php"; Gallery\\Database::open($argv[2]);',str(h.ROOT),str(var)],check=True,capture_output=True)
 with sqlite3.connect(var/'gallery.sqlite') as db:
  now='2026-11-10T00:00:00Z'
  for identifier,name in [(OWNER,USER),(OTHER,'other_import')]:
   db.execute('INSERT INTO users(id,username,email,password_hash,created_at)VALUES(?,?,?,?,?)',(identifier,name,name+'@example.test','synthetic-not-a-login-hash',now))
  for identifier,owner in [(ALBUM,OWNER),(FOREIGN,OTHER)]:
   db.execute('INSERT INTO albums(id,user_id,title,visibility,created_at,updated_at)VALUES(?,?,?,?,?,?)',(identifier,owner,'Offline album','private',now,now))

def run(var,folder,*args,expected=0):
 env=dict(os.environ,APP_VAR_DIR=str(var),APP_BASE_URL='http://127.0.0.1:18762',APP_STORAGE_DRIVER='local',APP_MODERATE_UPLOADS='0')
 # Source metadata tests must not inherit any connected storage profile from the host.
 env.pop('APP_STORAGE_PROFILES',None);env.pop('APP_STORAGE_PROFILE',None)
 result=subprocess.run(['php','bin/import-images.php','--user',USER,'--directory',str(folder),*args],cwd=h.ROOT,env=env,capture_output=True,text=True)
 assert result.returncode==expected,(result.returncode,result.stdout,result.stderr)
 assert not result.stderr,result.stderr
 parsed=json.loads(result.stdout)
 assert str(folder) not in result.stdout and str(var) not in result.stdout,'Absolute paths leaked in report'
 return parsed

def count(var):
 with sqlite3.connect(var/'gallery.sqlite') as db:return db.execute('SELECT COUNT(*) FROM images').fetchone()[0]

def digest_tree(folder):
 return {str(p.relative_to(folder)):hashlib.sha256(p.read_bytes()).hexdigest() for p in folder.rglob('*') if p.is_file() and not p.is_symlink()}

def png(width,height):
 return subprocess.check_output(['php','-r','$im=imagecreatetruecolor((int)$argv[1],(int)$argv[2]);imagefill($im,0,0,imagecolorallocate($im,70,150,190));imagepng($im);imagedestroy($im);',str(width),str(height)])

def main():
 with tempfile.TemporaryDirectory(prefix='gallery-import-test-') as temporary:
  root=Path(temporary);var=root/'var';folder=root/'offline';folder.mkdir();fixture(var)
  original=h.png();(folder/'one.png').write_bytes(original)
  nested=folder/'nested';nested.mkdir();(nested/'extra.png').write_bytes(png(31,17))
  (folder/'notes.txt').write_text('Synthetic note, not an image')
  before=digest_tree(folder)
  report=run(var,folder,'--album',ALBUM)
  assert report['mode']=='dry-run' and report['visibility']=='private'
  assert report['summary']['ready']==1 and report['summary']['skipped']==1
  assert count(var)==0 and not list((var/'media').rglob('*'))
  assert digest_tree(folder)==before
  limited=run(var,folder,'--recursive','--limit','1')
  assert limited['summary']['scanned']==1 and limited['summary']['limit_reached']
  CHECKS.append('default dry-run inspects only the current folder and bounded files, imports no media and preserves offline source bytes')

  report=run(var,folder,'--album',ALBUM,'--execute')
  assert report['summary']['imported']==1 and count(var)==1
  imported=next(item['id'] for item in report['items'] if item['status']=='imported')
  with sqlite3.connect(var/'gallery.sqlite') as db:
   row=db.execute('SELECT user_id,album_id,visibility,sha256,original_path FROM images WHERE id=?',(imported,)).fetchone()
   assert row[:4]==(OWNER,ALBUM,'private',hashlib.sha256(original).hexdigest())
   assert (var/'media'/row[4]).read_bytes()==original
  retried=run(var,folder,'--album',ALBUM,'--execute')
  assert retried['summary']['imported']==0 and retried['summary']['duplicates']==1 and count(var)==1
  recursive=run(var,folder,'--recursive','--execute')
  assert recursive['summary']['imported']==1 and recursive['summary']['duplicates']==1 and count(var)==2
  assert digest_tree(folder)==before
  assert not list((var/'incoming').iterdir())
  CHECKS.append('execute uses the normal upload pipeline, private ownership and selected album; retries skip checksums and optional recursion preserves sources')

  (folder/'bad.png').write_text('Not an image')
  outside=root/'outside.png';outside.write_bytes(png(35,19));(folder/'linked.png').symlink_to(outside)
  partial=run(var,folder,'--execute',expected=1)
  assert partial['summary']['failed']==1 and partial['summary']['skipped']==2 and count(var)==2
  assert next(item for item in partial['items'] if item['filename']=='linked.png')['reason']=='unsafe_file'
  assert next(item for item in partial['items'] if item['filename']=='bad.png')['reason']=='invalid_image'
  assert outside.read_bytes()==png(35,19)
  denied=run(var,folder,'--album',FOREIGN,'--execute',expected=2);assert 'error' in denied and count(var)==2
  invalid=run(var,folder,'--limit','1001',expected=2);assert 'error' in invalid
  ambiguous=run(var,folder,'--dry-run','--execute',expected=2);assert 'error' in ambiguous
  linked_dir=root/'linked-folder';linked_dir.symlink_to(folder,target_is_directory=True)
  denied=run(var,linked_dir,expected=2);assert 'error' in denied
  with sqlite3.connect(var/'gallery.sqlite') as db:db.execute("UPDATE users SET status='disabled' WHERE id=?",(OWNER,))
  denied=run(var,folder,'--execute',expected=2);assert 'error' in denied and count(var)==2
  assert not list((var/'incoming').iterdir())
  CHECKS.append('invalid images and symlinks are refused without touching sources; foreign albums, disabled users and unsafe CLI arguments never import')

if __name__=='__main__':
 OUT.mkdir(parents=True,exist_ok=True)
 report={'command':'python3 tests/import5.py','scope':'synthetic ordinary image folders only; no external storage account','synthetic_data_only':True}
 try:
  main();report.update(ok=True,checks=CHECKS,cleanup='temporary SQLite/media/source fixtures removed');print('PASS:',len(CHECKS),'offline import workflows')
 except BaseException as error:
  report.update(ok=False,checks=CHECKS,error=repr(error));raise
 finally:(OUT/'import-report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
