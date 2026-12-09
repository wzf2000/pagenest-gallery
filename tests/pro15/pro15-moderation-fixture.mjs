import {execFileSync} from 'node:child_process';
export function resetPending(fixture){
 if(fixture.synthetic_only!==true||fixture.format!=='pro15-synthetic-fixture-v1'||fixture.runtime!=='/tmp/pro15-qa/runtime'||fixture.pending_ids?.length!==25)throw new Error('Synthetic moderation fixture required');
 execFileSync('python3',['-c',`import json,sys,sqlite3,pathlib
j=json.load(sys.stdin);runtime=pathlib.Path(j['runtime']);assert runtime==pathlib.Path('/tmp/pro15-qa/runtime')and runtime.resolve()==runtime
f=json.loads((runtime/'fixture.json').read_text());assert f['synthetic_only']and f['pending_ids']==j['pending_ids']and f['user_id']==j['user_id']
db=sqlite3.connect(runtime/'gallery.sqlite');db.execute('PRAGMA foreign_keys=ON')
for ident in j['pending_ids']:
 row=db.execute('SELECT user_id,title FROM images WHERE id=?',(ident,)).fetchone();assert row and row[0]==j['user_id']and row[1].startswith('Pro15 Review ')
 db.execute("UPDATE images SET moderation_status='pending' WHERE id=?",(ident,))
db.commit();db.close()`,],{input:JSON.stringify(fixture),stdio:['pipe','pipe','pipe']});
}
