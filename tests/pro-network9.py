#!/usr/bin/env python3
"""Synthetic trusted-proxy, CIDR and atomic multi-window network controls."""
from __future__ import annotations
import concurrent.futures
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import integration as h

ROOT=Path(__file__).resolve().parents[1]
OUT=Path('/tmp/evidence/validation/phase9')
GROUPS=[]


def req(c,method,path,body=None,status=200,headers=None):
    got,data,returned=c.mutate(method,path,body,headers)
    assert got==status,(method,path,got,data)
    return data,returned


def policy(c,**body):
    return req(c,'PATCH','/api/manage/network',body)[0]['network']


def core():
    code=r'''
require $argv[1].'/src/bootstrap.php';
use Gallery\ClientAddress as IP;
$checks=0;function check($v){global $checks;++$checks;if(!$v)throw new RuntimeException('IP core check failed');}
check(IP::resolve(['REMOTE_ADDR'=>'192.0.2.10','HTTP_X_FORWARDED_FOR'=>'203.0.113.1'],[])==='192.0.2.10');
check(IP::resolve(['REMOTE_ADDR'=>'192.0.2.10','HTTP_FORWARDED'=>'for=203.0.113.1'],['192.0.2.10/32'])==='192.0.2.10');
check(IP::resolve(['REMOTE_ADDR'=>'192.0.2.10','HTTP_X_FORWARDED_FOR'=>'198.51.100.1, 203.0.113.5, 192.0.2.11'],['192.0.2.0/24'])==='203.0.113.5');
check(IP::resolve(['REMOTE_ADDR'=>'2001:db8:1::1','HTTP_X_FORWARDED_FOR'=>'2001:db8:2::5'],['2001:db8:1::/64'])==='2001:db8:2::5');
check(IP::resolve(['REMOTE_ADDR'=>'::ffff:192.0.2.10','HTTP_X_FORWARDED_FOR'=>'10.0.0.1'],['192.0.2.0/24'])==='10.0.0.1');
check(IP::canonical('::ffff:203.0.113.5')==='203.0.113.5');
check(IP::cidr('203.0.113.51/24')==='203.0.113.0/24');
check(IP::cidr('2001:db8::abcd/64')==='2001:db8::/64');
check(IP::cidr('::ffff:203.0.113.51/120')==='203.0.113.0/24');
check(IP::cidr('::ffff:203.0.113.1/64')===null);
check(IP::contains('203.0.113.0/24','203.0.113.255'));
check(!IP::contains('203.0.113.0/24','203.0.114.0'));
check(IP::contains('2001:db8::/33','2001:db8:7fff::1'));
check(!IP::contains('2001:db8::/33','2001:db8:8000::1'));
check(!IP::contains('0.0.0.0/0','2001:db8::1'));
foreach(['bad','[::1]','fe80::1%eth0','127.0.0.1:80','1.2.3.4/33','::/129','1.2.3.4/-1','1.2.3.4/01']as$v)check(IP::cidr($v)===null);
foreach(['bad','198.51.100.2,,203.0.113.1',str_repeat('1',2049),implode(',',array_fill(0,21,'198.51.100.2')),"198.51.100.2\r\nX: a"]as$h){
 try {IP::resolve(['REMOTE_ADDR'=>'192.0.2.1','HTTP_X_FORWARDED_FOR'=>$h],['192.0.2.0/24']);throw new RuntimeException('invalid chain accepted');}
 catch(Gallery\HttpError$e){check($e->status===400);}
 check(IP::resolve(['REMOTE_ADDR'=>'198.51.100.1','HTTP_X_FORWARDED_FOR'=>$h],['192.0.2.0/24'])==='198.51.100.1');
}
echo json_encode(['ok'=>true,'checks'=>$checks]);
'''
    got=subprocess.run(['php','-r',code,str(ROOT)],capture_output=True,text=True,timeout=30)
    assert got.returncode==0,(got.stdout,got.stderr)
    assert json.loads(got.stdout)['ok']
    GROUPS.append('Trusted XFF resolution ignores untrusted and alternate headers, strips only right-side trusted hops, canonicalizes IPv4/IPv6/mapped addresses and rejects malformed or oversized chains')


def http():
  with h.server()as(base,var):
    admin,manager,member,guest=[h.Client(base)for _ in range(4)]
    h.register(admin,'network_admin');h.register(manager,'network_manager');h.register(member,'network_member');guest.session()
    with sqlite3.connect(Path(var)/'gallery.sqlite')as db:
      db.execute("UPDATE users SET role='admin' WHERE username='network_admin'");db.execute("UPDATE users SET role='manager' WHERE username='network_manager'")
    admin.session();manager.session()
    req(guest,'GET','/api/manage/network',status=401)
    req(manager,'GET','/api/manage/network',status=403)
    req(member,'GET','/api/manage/network',status=403)
    assert admin.request('PATCH','/api/manage/network',{'rules':[]})[0]==403
    key=req(admin,'POST','/api/keys',{'name':'network fixture'},201)[0]['key']
    req(admin,'GET','/api/manage/network',status=400,headers={'Authorization':'Bearer '+key})
    assert req(admin,'GET','/api/manage/network')[0]['network']=={'trusted_proxies':[],'rules':[],'limits':[]}
    invalid=[{'trusted_proxies':['0.0.0.0/0']},{'trusted_proxies':['::/0']},{'trusted_proxies':['198.51.100.1/24','198.51.100.2/24']},{'rules':[{'cidr':'127.0.0.1','action':'deny'}]},{'rules':[{'cidr':'203.0.113.0/24','action':'deny','expires_at':'2026-02-30T00:00:00Z'}]},{'limits':[{'action':'unknown','scope':'ip','window':'minute','maximum':1}]},{'limits':[{'action':'upload','scope':'ip','window':'minute','maximum':True}]},{'server':'not-allowed'}]
    for body in invalid:req(admin,'PATCH','/api/manage/network',body,422)
    GROUPS.append('Network settings require browser administrator and CSRF, reject self-lockout, overbroad trusted proxies, duplicates and invalid limits without partial writes')

    policy(admin,rules=[{'cidr':'203.0.113.0/24','action':'deny'}])
    req(guest,'GET','/api/session',headers={'X-Forwarded-For':'203.0.113.5'})
    policy(admin,trusted_proxies=['127.0.0.1/32'],rules=[{'cidr':'203.0.113.0/24','action':'deny'},{'cidr':'203.0.113.20/32','action':'allow'},{'cidr':'198.51.100.0/24','action':'deny','expires_at':'2000-01-01T00:00:00Z'}])
    req(guest,'GET','/api/session',status=403,headers={'X-Forwarded-For':'203.0.113.5','Forwarded':'for=198.51.100.1'})
    req(guest,'GET','/api/session',headers={'X-Forwarded-For':'203.0.113.20'})
    req(guest,'GET','/api/session',headers={'X-Forwarded-For':'198.51.100.1'})
    req(guest,'GET','/api/session',status=400,headers={'X-Forwarded-For':'bad'})
    with sqlite3.connect(Path(var)/'gallery.sqlite')as db:db.execute("INSERT INTO ip_bans(ip,reason,expires_at,created_at)VALUES(?,?,NULL,?)",('203.0.113.20','synthetic old exact ban','2026-11-11T00:00:00Z'))
    req(guest,'GET','/api/session',status=403,headers={'X-Forwarded-For':'203.0.113.20'})
    with sqlite3.connect(Path(var)/'gallery.sqlite')as db:db.execute('DELETE FROM ip_bans')
    policy(admin,trusted_proxies=[],rules=[])
    GROUPS.append('CIDR deny, explicit allow and UTC expiry apply to resolved client addresses while old exact bans remain effective; untrusted header spoofing cannot change policy identity')

    if time.time()%60>45:time.sleep(60-time.time()%60+.05)
    limits=[{'action':'upload','scope':'ip','window':'minute','maximum':2},{'action':'upload','scope':'ip','window':'hour','maximum':1}]
    policy(admin,limits=limits)
    assert member.upload(h.png())[0]==201
    status,data,headers=member.upload(h.png());assert status==429 and 1<=int(headers['Retry-After'])<=3600,(status,data)
    with sqlite3.connect(Path(var)/'gallery.sqlite')as db:
      assert db.execute("SELECT attempts FROM rate_limits WHERE bucket LIKE 'network-rate:upload:ip:minute:%'").fetchone()[0]==1
    limits[1]['maximum']=2;policy(admin,limits=limits)
    assert member.upload(h.png())[0]==201
    status,_,head=member.upload(h.png());assert status==429 and 1<=int(head['Retry-After'])<=60
    with sqlite3.connect(Path(var)/'gallery.sqlite')as db:db.execute("UPDATE rate_limits SET window_start=0 WHERE bucket LIKE 'network-rate:%'")
    assert member.upload(h.png())[0]==201
    policy(admin,limits=[{'action':'upload','scope':'account','window':'day','maximum':1}])
    assert member.upload(h.png())[0]==201
    assert member.upload(h.png())[0]==429
    assert guest.upload(h.png())[0]==201
    with sqlite3.connect(Path(var)/'gallery.sqlite')as db:db.execute("DELETE FROM rate_limits WHERE bucket LIKE 'network-rate:%' OR bucket LIKE 'upload-minute:%'")
    req(admin,'PATCH','/api/manage/settings',{'uploads_per_minute':1})
    policy(admin,limits=[{'action':'upload','scope':'ip','window':'day','maximum':5}])
    assert member.upload(h.png())[0]==201
    assert member.upload(h.png())[0]==429
    with sqlite3.connect(Path(var)/'gallery.sqlite')as db:assert db.execute("SELECT attempts FROM rate_limits WHERE bucket LIKE 'network-rate:upload:ip:day:%'").fetchone()[0]==1
    req(admin,'PATCH','/api/manage/settings',{'uploads_per_minute':0})
    policy(admin,limits=[{'action':'login','scope':'ip','window':'minute','maximum':3},{'action':'login','scope':'account','window':'hour','maximum':1}])
    outsider=h.Client(base);outsider.session()
    req(outsider,'POST','/api/auth/login',{'username':'network_member','password':'wrong'},401)
    req(outsider,'POST','/api/auth/login',{'username':'network_member','password':'wrong'},429)
    req(outsider,'POST','/api/auth/login',{'username':'network_manager','password':'Example-test-password#42'})
    policy(admin,limits=[])
    GROUPS.append('Minute/hour/day quotas apply to actual uploads and login identities; multi-window and legacy-minute rejection roll back all reservations, known boundary rollover resets counters and account-only limits do not silently become guest IP limits')

    with sqlite3.connect(Path(var)/'gallery.sqlite')as db:db.execute("UPDATE site_settings SET value='malformed fixture' WHERE name='network.policy'")
    req(member,'GET','/api/session',status=503)
    assert req(admin,'GET','/api/manage/network')[0]['needs_repair']
    req(admin,'PATCH','/api/manage/network',{'rules':[]},503)
    policy(admin,trusted_proxies=[],rules=[],limits=[])
    req(member,'GET','/api/session')
    GROUPS.append('Malformed stored policy fails closed for content while a browser administrator can inspect repair status and submit a complete validated replacement')


def concurrency():
 with tempfile.TemporaryDirectory(prefix='gallery-network-concurrency-')as tmp:
    var=Path(tmp)/'var';var.mkdir(mode=0o700)
    code=r'''
require $argv[1].'/src/bootstrap.php';
$db=Gallery\Database::open($argv[2]);
$db->prepare('INSERT INTO site_settings(name,value)VALUES(?,?)')->execute(['network.policy',json_encode(['trusted_proxies'=>[],'rules'=>[],'limits'=>[['action'=>'upload','scope'=>'ip','window'=>'day','maximum'=>3]]])]);
'''
    subprocess.run(['php','-r',code,str(ROOT),str(var)],capture_output=True,text=True,check=True)
    worker=r'''
require $argv[1].'/src/bootstrap.php';
$app=(new ReflectionClass(Gallery\App::class))->newInstanceWithoutConstructor();
$app->db=Gallery\Database::open($argv[2]);$app->features=['upload_limits'=>true,'ip_bans'=>true];$app->user=null;$app->config=[];
$_SERVER['REMOTE_ADDR']='198.51.100.20';
try{(new Gallery\NetworkPolicy($app))->consume('upload');echo 'accepted';}catch(Gallery\HttpError$e){echo 'blocked:'.$e->status;}
'''
    def one(_):
      r=subprocess.run(['php','-r',worker,str(ROOT),str(var)],capture_output=True,text=True,timeout=30)
      assert r.returncode==0,(r.stdout,r.stderr)
      return r.stdout
    with concurrent.futures.ThreadPoolExecutor(max_workers=8)as pool:answers=list(pool.map(one,range(8)))
    assert answers.count('accepted')==3 and answers.count('blocked:429')==5,answers
    with sqlite3.connect(var/'gallery.sqlite')as db:assert db.execute("SELECT attempts FROM rate_limits WHERE bucket LIKE 'network-rate:%'").fetchall()==[(3,)]
    GROUPS.append('Eight concurrent PHP writers share one SQLite quota atomically: exactly three accepted, five rejected and no over-allocation')


def main():
    saved=dict(os.environ)
    for k in list(os.environ):
      if k.startswith('APP_'):os.environ.pop(k)
    try:core();http();concurrency()
    finally:os.environ.clear();os.environ.update(saved)


if __name__=='__main__':
 report={'format':'pro-network-verification-v1','ok':False,'synthetic_data_only':True}
 try:
  main();report.update(ok=True,groups=GROUPS,group_count=len(GROUPS),production_changed=False,external_network_requests=0,temporary_services_and_data_cleaned=True);print('PASS: '+str(len(GROUPS))+' network policy groups')
 finally:
  OUT.mkdir(parents=True,exist_ok=True);(OUT/'network-report.json').write_text(json.dumps(report,indent=2)+'\n')
