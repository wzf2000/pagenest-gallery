#!/usr/bin/env python3
"""Keep-alive method/header/body isolation; synthetic objects, no cloud access."""
from __future__ import annotations

import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
import tempfile
import threading

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT.parent / 'evidence/validation/phase6-oss/storage-connection-reuse-report.json'


class State:
    def __init__(self):
        self.lock = threading.Lock()
        self.connection_count = 0
        self.requests = []
        self.objects = {}
        self.count_path = None


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def setup(self):
        super().setup()
        with self.server.state.lock:
            self.server.state.connection_count += 1
            self.connection_id = self.server.state.connection_count

    def log_message(self, *args):
        pass

    def respond(self, status, body=b'', length=None):
        self.send_response(status)
        self.send_header('Content-Length', str(len(body) if length is None else length))
        self.send_header('Set-Cookie', 'fixture_session=never-forward-this; Path=/; HttpOnly')
        self.end_headers()
        if self.command != 'HEAD' and body:
            self.wfile.write(body)

    def capture_request(self):
        data = self.rfile.read(int(self.headers.get('Content-Length', '0')))
        record = {'method': self.command, 'path': self.path, 'body': data,
                  'headers': {k.lower(): v for k, v in self.headers.items()},
                  'connection': self.connection_id}
        with self.server.state.lock:
            self.server.state.requests.append(record)
            if self.server.state.count_path is not None:
                self.server.state.count_path.write_text(str(len(self.server.state.requests)))
        return record

    def do_HEAD(self):
        request = self.capture_request()
        if 'authorization' not in request['headers']:
            return self.respond(403)
        value = self.server.state.objects.get(self.path)
        self.respond(200 if value is not None else 404, length=len(value or b''))

    def do_GET(self):
        self.capture_request()
        if self.path.endswith('/failure.bin'):
            return self.respond(503, b'fixture provider response must never be logged')
        if self.path.endswith('/switch-close.bin'):
            # Simulate a server retiring an apparently reusable connection.
            # Deliberately omit Connection: close so the client sees a stale
            # keep-alive connection when the FIN arrives after this response.
            self.respond(200, b'close the previous reusable read connection')
            self.wfile.flush()
            self.close_connection = True
            return
        value = self.server.state.objects.get(self.path)
        self.respond(200 if value is not None else 404, value or b'')

    def do_PUT(self):
        request = self.capture_request()
        if self.path in self.server.state.objects:
            return self.respond(409)
        self.server.state.objects[self.path] = request['body']
        self.respond(200)

    def do_DELETE(self):
        self.capture_request()
        self.server.state.objects.pop(self.path, None)
        self.respond(204)


PHP = r'''<?php
declare(strict_types=1);
require $argv[1] . '/src/bootstrap.php';
use Gallery\Storage\ObjectClient;
use Gallery\HttpError;
$directory = $argv[2];
$profile=['driver'=>'oss','endpoint'=>'http://127.0.0.1:'.$argv[3],
 'bucket'=>'fixture-reuse-bucket','region'=>'cn-test','access_key_id'=>'fixture-reuse-id',
 'access_key_secret'=>'fixture-reuse-secret','prefix'=>'isolated-reuse',
 'path_style'=>true,'allow_http_loopback'=>true];
$checks=[];
$a="First synthetic payload\0A";$b="Second longer fixture payload\0BBBBBBBB";
file_put_contents($directory.'/a.bin',$a);file_put_contents($directory.'/b.bin',$b);
$client=new ObjectClient($profile);
$copy=clone $client;
$otherProfile=$profile;$otherProfile['prefix']='second-isolated';
$otherProfile['access_key_id']='second-reuse-id';$otherProfile['access_key_secret']='second-reuse-secret';
$other=new ObjectClient($otherProfile);
if(trim(file_get_contents($argv[4]))!=='0')throw new RuntimeException('Constructors or clone issued HTTP requests');
$cache=new ReflectionProperty(ObjectClient::class,'cache');$cache->setAccessible(true);
if(!($cache->getValue($client) instanceof CurlShareHandle)||$cache->getValue($client)===$cache->getValue($copy)||$cache->getValue($client)===$cache->getValue($other)||$cache->getValue($copy)===$cache->getValue($other))throw new RuntimeException('Independent clients shared mutable cache instances');
try{$client->head('missing.png');throw new RuntimeException('Missing key was accepted');}
catch(HttpError$error){if($error->status!==404)throw$error;}
$client->put('first.png',$directory.'/a.bin','image/png',ifAbsent:true);
if($client->head('first.png')!==strlen($a))throw new RuntimeException('HEAD length changed');
if($client->download('first.png',$directory.'/get.bin')!==strlen($a)||file_get_contents($directory.'/get.bin')!==$a)throw new RuntimeException('GET inherited another method');
$client->put('second.jpg',$directory.'/b.bin','image/jpeg',ifAbsent:true);
if($client->download('second.jpg',$directory.'/get.bin')!==strlen($b)||file_get_contents($directory.'/get.bin')!==$b)throw new RuntimeException('Second payload mismatched');
$client->delete('first.png');
try{$client->head('first.png');throw new RuntimeException('Deleted key remained');}
catch(HttpError$error){if($error->status!==404)throw$error;}
try{$client->download('failure.bin',$directory.'/bad.bin');throw new RuntimeException('Provider failure accepted');}
catch(HttpError$error){if($error->status!==502)throw$error;}
$diagnostic=$client->failureDiagnostic();
if(is_file($directory.'/bad.bin'))throw new RuntimeException('Partial failed body retained');
if($client->head('second.jpg')!==strlen($b)||$client->failureDiagnostic()!==null)throw new RuntimeException('Failure state leaked into later request');
if($client->download('second.jpg',$directory.'/get.bin')!==strlen($b)||file_get_contents($directory.'/get.bin')!==$b)throw new RuntimeException('Client failed after provider error');
$client->delete('second.jpg');
$client->download('switch-close.bin',$directory.'/get.bin');
usleep(150000);
$large=fopen($directory.'/large.bin','wb');
for($i=0;$i<16;++$i)fwrite($large,str_repeat('LARGE-SYNTHETIC-',1024));
fclose($large);
if(filesize($directory.'/large.bin')!==262144)throw new RuntimeException('Large streaming fixture size changed');
$client->put('third.bin',$directory.'/large.bin','application/octet-stream',ifAbsent:true);
if($client->head('third.bin')!==262144)throw new RuntimeException('Large streamed HEAD mismatched');
if($client->download('third.bin',$directory.'/get.bin')!==262144||hash_file('sha256',$directory.'/get.bin')!==hash_file('sha256',$directory.'/large.bin'))throw new RuntimeException('Large streamed payload mismatched after stale connection');
$client->delete('third.bin');
$copy->put('clone.png',$directory.'/a.bin','image/png',ifAbsent:true);
$copy->download('clone.png',$directory.'/get.bin');
if(file_get_contents($directory.'/get.bin')!==$a)throw new RuntimeException('Clone payload differed');
$other->put('other.png',$directory.'/b.bin','image/jpeg',ifAbsent:true);
$other->download('other.png',$directory.'/get.bin');
if(file_get_contents($directory.'/get.bin')!==$b)throw new RuntimeException('Other client payload differed');
$client->download('clone.png',$directory.'/get.bin');
if(file_get_contents($directory.'/get.bin')!==$a)throw new RuntimeException('Other client changed original connection options');
$copy->delete('clone.png');$other->delete('other.png');
unset($client,$copy,$other);
$invalid=0;
foreach([0,121,'10',1.5]as$value){try{new ObjectClient($profile+['connect_timeout_seconds'=>$value]);}catch(Throwable){++$invalid;}}
if($invalid!==4)throw new RuntimeException('Invalid connection timeout accepted');
echo json_encode(['ok'=>true,'failure_diagnostic'=>$diagnostic,'invalid_timeouts_rejected'=>$invalid,'constructors_http_requests'=>0,'independent_share_instances'=>3],JSON_THROW_ON_ERROR).PHP_EOL;
'''


def main():
    state = State()
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.daemon_threads = True
    server.state = state
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with tempfile.TemporaryDirectory(prefix='gallery-reuse-fixture-') as temporary:
            path = Path(temporary)
            state.count_path = path / 'request-count.txt'
            state.count_path.write_text('0')
            script = path / 'client.php'
            script.write_text(PHP)
            result = subprocess.run(['php', str(script), str(ROOT), str(path), str(server.server_port), str(state.count_path)],
                                    capture_output=True, text=True, timeout=30)
            assert result.returncode == 0, (result.returncode, result.stdout, result.stderr)
            response = json.loads(result.stdout)
        requests = state.requests
        assert len(requests) == 29, len(requests)
        assert state.connection_count == 6, state.connection_count
        assert len(requests) > state.connection_count
        put_positions = [i for i, r in enumerate(requests) if r['method'] == 'PUT']
        assert len(put_positions) == 5
        assert len({requests[i]['connection'] for i in put_positions}) == 5
        for position in put_positions:
            assert requests[position]['connection'] != requests[position-1]['connection']
            assert requests[position+1]['method'] == 'HEAD'
            assert requests[position+1]['connection'] == requests[position]['connection']
        for start, end in zip(put_positions[:3], put_positions[1:3] + [20]):
            assert all(r['connection'] == requests[start]['connection'] for r in requests[start:end])
        assert sum(r['method'] == 'PUT' and r['path'].endswith('/third.bin') for r in requests) == 1
        assert len(next(r['body'] for r in requests if r['method'] == 'PUT' and r['path'].endswith('/third.bin'))) == 262144
        for request in requests:
            headers, method = request['headers'], request['method']
            if method == 'PUT':
                assert headers['authorization'].startswith('OSS4-HMAC-SHA256 ')
                assert headers['x-oss-object-acl'] == 'private'
                assert headers['x-oss-forbid-overwrite'] == 'true'
                assert headers['content-md5'] == base64.b64encode(hashlib.md5(request['body']).digest()).decode()
                expected_mime = {'first.png': 'image/png', 'second.jpg': 'image/jpeg', 'third.bin': 'application/octet-stream',
                                 'clone.png':'image/png','other.png':'image/jpeg'}
                assert headers['content-type'] == expected_mime[request['path'].rsplit('/',1)[-1]]
            else:
                assert request['body'] == b''
                assert not any(k in headers for k in ['content-md5','x-oss-object-acl','x-oss-forbid-overwrite','content-type'])
                assert 'content-length' not in headers or headers['content-length'] == '0'
                if 'authorization' not in headers:
                    assert method == 'HEAD' and headers.get('cache-control') == 'no-store'
                else:
                    assert headers['authorization'].startswith('OSS4-HMAC-SHA256 ')
            assert 'cookie' not in headers
            if 'authorization' in headers:
                expected_key = 'second-reuse-id' if '/second-isolated/' in request['path'] else 'fixture-reuse-id'
                assert 'Credential='+expected_key+'/' in headers['authorization']
        anonymous = [r for r in requests if 'authorization' not in r['headers']]
        assert len(anonymous) == 5
        clone_requests = [r for r in requests if r['path'].endswith('/clone.png')]
        assert {r['connection'] for r in clone_requests} == {4,5}
        assert all(r['connection'] == 6 and '/second-isolated/' in r['path'] for r in requests if r['path'].endswith('/other.png'))
        assert response['constructors_http_requests'] == 0 and response['independent_share_instances'] == 3
        diag = response['failure_diagnostic']
        timings = {'total_seconds','name_lookup_seconds','connect_seconds','tls_seconds','start_transfer_seconds'}
        assert set(diag) == timings | {'method','http_status','curl_errno','over_limit'}
        assert diag['method'] == 'GET' and diag['http_status'] == 503 and diag['curl_errno'] == 0 and not diag['over_limit']
        assert all(isinstance(diag[k], (int,float)) and 0 <= diag[k] <= 3600 for k in timings)
        assert not state.objects
        report = {'ok': True, 'synthetic_only': True, 'cloud_requests_performed': False,
                  'request_count': len(requests), 'tcp_connections': state.connection_count,
                  'groups': ['Each streamed PUT starts a fresh TCP connection; subsequent HEAD, GET and DELETE calls reuse it',
                             'Reset isolates anonymous authentication and upload body, ACL, MD5, MIME and method options',
                             'A server-retired keep-alive read connection does not cause stream rewind or duplicate PUT; 256KiB bytes and MD5 match',
                             'Failure diagnostics expose only bounded timings/status; partial bodies and invalid connection timeouts are rejected',
                             'Constructors and clone issue no HTTP; clone and different-credential clients keep independent cache/connection state and never forward Set-Cookie'],
                  'group_count': 5, 'cleanup': 'Owned fixture service and synthetic temporary files removed'}
        OUT.parent.mkdir(parents=True, exist_ok=True)
        OUT.write_text(json.dumps(report, indent=2)+'\n')
        print(json.dumps(report))
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=3)


if __name__ == '__main__':
    main()
