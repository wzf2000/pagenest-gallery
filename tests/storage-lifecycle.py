#!/usr/bin/env python3
"""Synthetic private object lifecycle; no cloud credentials or production data."""
from __future__ import annotations
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import tempfile
import threading

ROOT = Path(__file__).resolve().parents[1]
OBJECTS = {}
REQUESTS = []
FAIL_PUT = 0
FAIL_DELETE = 0

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_PUT(self):
        global FAIL_PUT
        REQUESTS.append(('PUT', self.path))
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        assert self.headers.get('Authorization', '').startswith(('OSS4-HMAC-SHA256 ', 'AWS4-HMAC-SHA256 '))
        assert self.headers.get('Content-MD5')
        if FAIL_PUT:
            FAIL_PUT -= 1
            self.send_response(503); self.end_headers(); return
        OBJECTS[self.path] = body
        self.send_response(200); self.send_header('Content-Length', '0'); self.end_headers()
    def do_GET(self):
        REQUESTS.append(('GET', self.path))
        body = OBJECTS.get(self.path)
        self.send_response(200 if body is not None else 404)
        self.send_header('Content-Length', str(len(body or b''))); self.end_headers()
        if body is not None: self.wfile.write(body)
    def do_HEAD(self):
        REQUESTS.append(('HEAD', self.path))
        if not self.headers.get('Authorization'):
            self.send_response(403); self.send_header('Content-Length', '0'); self.end_headers(); return
        body = OBJECTS.get(self.path)
        self.send_response(200 if body is not None else 404)
        self.send_header('Content-Length', str(len(body or b''))); self.end_headers()
    def do_DELETE(self):
        global FAIL_DELETE
        REQUESTS.append(('DELETE', self.path))
        if FAIL_DELETE:
            FAIL_DELETE -= 1
            self.send_response(503); self.end_headers(); return
        OBJECTS.pop(self.path, None)
        self.send_response(204); self.end_headers()

PHP = r'''<?php
require $argv[1] . '/src/bootstrap.php';
use Gallery\Storage\StorageManager;
$root = $argv[2]; $port = $argv[3]; $action = $argv[4];
$app = (new ReflectionClass(Gallery\App::class))->newInstanceWithoutConstructor();
$app->db = new PDO('sqlite:' . $root . '/test.sqlite');
$app->db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
$app->db->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
$app->db->exec("CREATE TABLE IF NOT EXISTS images(id TEXT PRIMARY KEY,storage_profile TEXT,storage_fingerprint TEXT,original_path TEXT,thumb_path TEXT,medium_path TEXT)");
$app->db->exec("CREATE TABLE IF NOT EXISTS storage_cleanup(id TEXT PRIMARY KEY,profile TEXT,fingerprint TEXT,object_key TEXT,created_at TEXT,attempts INTEGER,last_error TEXT,asset_kind TEXT NOT NULL DEFAULT 'media')");
$app->db->exec("CREATE TABLE IF NOT EXISTS retained_media_assets(image_id TEXT,kind TEXT,object_key TEXT,mime TEXT,size INTEGER,sha256 TEXT,storage_profile TEXT,fingerprint TEXT,state TEXT,PRIMARY KEY(image_id,kind))");
$profile = ['driver'=>'oss','endpoint'=>'http://127.0.0.1:' . $port,'bucket'=>'fixture-bucket','region'=>'cn-test-1','access_key_id'=>'fixture-id','access_key_secret'=>'fixture-secret','prefix'=>'private-media','allow_http_loopback'=>true,'path_style'=>true];
$app->config = ['var_dir'=>$root,'storage_dir'=>$root.'/media','storage'=>['active'=>'objects','profiles'=>['objects'=>$profile]]];
$manager = new StorageManager($app);
$id = 'aaaaaaaaaaaaaaaaaaaa'; $paths = ['2026/11/10/'.$id.'.png','2026/11/10/'.$id.'.th.png','2026/11/10/'.$id.'.md.png'];
$row = ['id'=>$id,'mime'=>'image/png','original_path'=>$paths[0],'thumb_path'=>$paths[1],'medium_path'=>$paths[2]];
if ($action === 'crash' || $action === 'local-crash') {
 if ($action === 'local-crash') $app->config['storage']['active']='local';
 $manager->reserve($row); @mkdir($root.'/media/2026/11/10',0700,true);
 file_put_contents($root.'/media/'.$paths[0], 'unfinished-synthetic-file');
 echo json_encode(['reserved'=>true]); exit;
}
if ($action === 'store-local') { $app->config['storage']['active']='local'; $action='store'; }
if ($action === 'store' || $action === 'rollback' || $action === 'locked') {
 @mkdir($root.'/media/2026/11/10',0700,true);
 foreach ($paths as $i=>$path) file_put_contents($root.'/media/'.$path, 'synthetic-fixture-'.$i);
 if ($action === 'rollback') {
  try { $manager->store($row); throw new Exception('Expected failed upload'); }
  catch (Gallery\HttpError $e) { $manager->rollbackPending(); echo json_encode(['error'=>$e->getCode()]); exit; }
 }
 $row = $manager->store($row);
 if ($action === 'locked') { $manager->runCleanup(); echo json_encode(['locked'=>true]); $manager->rollbackPending(); exit; }
 $q=$app->db->prepare('INSERT INTO images VALUES(?,?,?,?,?,?)'); $q->execute([$row['id'],$row['storage_profile'],$row['storage_fingerprint'],...$paths]);
 $manager->commitPending(); echo json_encode(['row'=>$row]); exit;
}
if ($action === 'recover') { echo json_encode($manager->runCleanup()); exit; }
$row = $app->db->query('SELECT * FROM images')->fetch();
if ($action === 'read') {
 $asset=$manager->materialize($row,'original'); $bytes=file_get_contents($asset['path']); if ($asset['temporary']) unlink($asset['path']);
 echo json_encode(['body'=>$bytes,'size'=>$manager->size($row,'original'),'temporary'=>$asset['temporary']]); exit;
}
if ($action === 'changed') {
 $app->config['storage']['profiles']['objects']['bucket']='different-bucket';
 try { $manager->materialize($row,'original'); throw new Exception('Expected fingerprint refusal'); }
 catch (Gallery\HttpError $e) { echo json_encode(['refused'=>true]); exit; }
}
if ($action === 'delete') {
 $app->db->beginTransaction(); $manager->queueRemoval($row); $app->db->exec('DELETE FROM images'); $app->db->commit();
 echo json_encode($manager->runCleanup()); exit;
}
throw new Exception('Unknown probe action');
'''

def main():
    global FAIL_PUT, FAIL_DELETE
    checks = []
    with tempfile.TemporaryDirectory(prefix='gallery-object-fixture-') as temporary:
        folder = Path(temporary); probe = folder / 'probe.php'; probe.write_text(PHP)
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        try:
            def run(action):
                result = subprocess.run(['php', str(probe), str(ROOT), str(folder), str(server.server_port), action],capture_output=True,text=True,check=True)
                return json.loads(result.stdout)
            stored = run('store')['row']
            assert stored['storage_profile'] == 'objects' and len(stored['storage_fingerprint']) == 64
            assert len(OBJECTS) == 3 and not list((folder/'media').rglob('*.png')) and not list((folder/'storage-journal').glob('*.json'))
            checks.append('all three private objects uploaded; local staging and journal removed after commit')
            read = run('read'); assert read == {'body':'synthetic-fixture-0','size':19,'temporary':True}
            assert not list((folder/'remote-read').iterdir())
            checks.append('private object GET/HEAD and temporary read cleanup')
            before = len(REQUESTS); assert run('changed')['refused'] and len(REQUESTS)==before
            checks.append('changed profile fingerprint refuses reads without contacting a different bucket')
            assert run('delete')['removed']==3 and not OBJECTS
            checks.append('database deletion and durable object cleanup queue')
            FAIL_PUT=1; run('rollback'); assert not OBJECTS and not list((folder/'storage-journal').glob('*.json'))
            checks.append('failed upload rolls back remote objects')
            FAIL_PUT=1; FAIL_DELETE=1; run('rollback'); assert list((folder/'storage-journal').glob('*.json'))
            assert run('recover')['pending']==0 and not OBJECTS and not list((folder/'storage-journal').glob('*.json'))
            checks.append('failed remote rollback retained and recovered from durable journal')
            before = len(REQUESTS); assert run('locked')['locked'] and not OBJECTS
            # Each PUT verifies anonymous denial; no recovery DELETE occurs while locked.
            assert [method for method,_ in REQUESTS[before:]] == ['PUT','HEAD']*3 + ['DELETE']*3
            checks.append('cleanup skips locked in-progress uploads')
            for action in ['crash','local-crash']:
                assert run(action)['reserved']
                assert list((folder/'media').rglob('*.png')) and list((folder/'storage-journal').glob('*.json'))
                assert run('recover')['pending']==0 and not list((folder/'media').rglob('*.png')) and not list((folder/'storage-journal').glob('*.json'))
            checks.append('pre-write reservations recover local and remote staging left by a hard process exit')
            local=run('store-local')['row'];assert local['storage_profile']=='local'
            assert len(list((folder/'media').rglob('*.png')))==3 and not list((folder/'storage-journal').glob('*.json'))
            assert run('read')=={'body':'synthetic-fixture-0','size':19,'temporary':False}
            assert run('delete')['removed']==3 and not list((folder/'media').rglob('*.png'))
            checks.append('committed local media survives reservation finalization and remains readable until deletion')
        finally:
            server.shutdown(); server.server_close(); thread.join(timeout=3)
    out = ROOT.parent / 'evidence/validation/phase5/storage'; out.mkdir(parents=True,exist_ok=True)
    (out/'lifecycle-report.json').write_text(json.dumps({'ok':True,'checks':checks,'synthetic_data_only':True,'real_cloud_tested':False,'cleanup':'Owned local HTTP fixture and temporary media/db removed'},indent=2)+'\n')
    print('PASS:',len(checks),'private object lifecycle groups')

if __name__=='__main__': main()
