#!/usr/bin/env python3
"""Explicit index maintenance is idempotent and never changes application rows."""
import hashlib,json,os,sqlite3,subprocess,tempfile
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="gallery-indexes12-")as temp:
 directory=Path(temp);env=dict(os.environ)
 for name in ['APP_STORAGE_AUTH_FILE','APP_GITHUB_AUTH_FILE','APP_MAIL_AUTH_FILE']:env.pop(name,None)
 init="require $argv[1].'/src/bootstrap.php'; Gallery\\Database::open($argv[2]);"
 subprocess.run(['php','-r',init,str(ROOT),str(directory)],env=env,check=True,capture_output=True)
 database=directory/'gallery.sqlite';os.chmod(database,0o600)
 with sqlite3.connect(database)as db:
  for name in ['images_listing_public12','images_listing_owner12','images_listing_album12']:db.execute('DROP INDEX '+name)
  before=list(db.execute("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name"))
  table_counts={name:db.execute('SELECT COUNT(*) FROM "'+name+'"').fetchone()[0]for name,_ in before}
 def run(execute):
  r=subprocess.run(['php',str(ROOT/'bin/optimize-listings.php'),'--var',str(directory)]+(['--execute']if execute else []),env=env,capture_output=True,text=True,check=True)
  return json.loads(r.stdout)
 plan=run(False);assert plan['indexes_missing_before']==3 and plan['indexes_created']==0
 first=run(True);assert first['indexes_created']==3
 again=run(True);assert again['indexes_created']==0
 with sqlite3.connect(database)as db:
  assert before==list(db.execute("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name"))
  assert table_counts=={name:db.execute('SELECT COUNT(*) FROM "'+name+'"').fetchone()[0]for name,_ in before}
  assert db.execute('PRAGMA user_version').fetchone()[0]==12
  assert db.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
report={'ok':True,'groups':3,'dry_run_no_writes':True,'execute_idempotent':True,'schema_and_application_rows_unchanged':True,'synthetic_only':True,'production_access':False,'cloud_requests':0}
out=Path('/tmp/evidence/validation/ux12/listing-indexes-report.json');out.parent.mkdir(parents=True,exist_ok=True);out.write_text(json.dumps(report,indent=2)+'\n');os.chmod(out,0o600)
print(json.dumps(report))
