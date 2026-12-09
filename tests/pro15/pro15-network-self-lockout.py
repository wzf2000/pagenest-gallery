#!/usr/bin/env python3
"""Regression for proposed-proxy self-lockout; only independent synthetic HTTP state."""
from __future__ import annotations
import argparse,datetime as dt,importlib.util,json,os,sqlite3,sys
from pathlib import Path

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--root',default=os.environ.get('PRO15_ROOT',str(Path(__file__).resolve().parents[2])))
parser.add_argument('--output',default=os.environ.get('PRO15_OUTPUT_DIR','/tmp/evidence/validation/pro15/backend-r05'))
parser.add_argument('--expect-vulnerable',action='store_true')
a=parser.parse_args();root=Path(a.root).resolve();out=Path(a.output).resolve()
assert str(root).startswith(('/tmp/img-wzf-pro15','/tmp/pro15-')) and '/private/' not in str(root), 'Only independent Pro15 temporary source is accepted; production is forbidden'
assert (root/'src/NetworkPolicy.php').is_file() and (root/'tests/integration.py').is_file()
assert str(out).startswith('/tmp/evidence/validation/pro15/'), 'Keep synthetic proof in its own temporary evidence area'
os.umask(0o077);out.mkdir(parents=True,exist_ok=True)
spec=importlib.util.spec_from_file_location('pro15_http_helpers',root/'tests/integration.py');h=importlib.util.module_from_spec(spec);spec.loader.exec_module(h);h.ROOT=root
report={'format':'pro15-network-self-lockout-v1','ok':False,'vulnerable_baseline_mode':a.expect_vulnerable,'synthetic_only':True,'production_or_cloud_requests':0,'groups':[]}
checks=[]
def check(value,label):
 if not value:raise AssertionError(label)
 checks.append(label)
def request(c,method,path,body=None,status=200,headers=None):
 got,data,_=c.mutate(method,path,body,headers);check(got==status,method+' '+path+' returns '+str(status)+' (actual '+str(got)+')');return data
saved=dict(os.environ)
for k in list(os.environ):
 if k.startswith('APP_')or k.lower()in('http_proxy','https_proxy','all_proxy'):os.environ.pop(k)
os.environ.update(NO_PROXY='*',no_proxy='*',APP_STORAGE_DRIVER='local',APP_STORAGE_PROFILE='local',APP_REQUIRE_EMAIL_CONFIRMATION='0',APP_GITHUB_AUTH_FILE='',APP_MAIL_AUTH_FILE='',APP_CAPTCHA_AUTH_FILE='',APP_MEDIA_ORIGINS='{}',APP_STORAGE_PROFILES='{}')
try:
 with h.server() as(base,var):
  fixture=Path(var);admin=h.Client(base);account=h.register(admin,'pro15_network_admin')
  with sqlite3.connect(fixture/'gallery.sqlite') as db:db.execute("UPDATE users SET role='admin' WHERE id=?",(account['id'],))
  admin.session();empty={'trusted_proxies':[],'rules':[],'limits':[]};request(admin,'PATCH','/api/manage/network',empty)
  def current():return request(admin,'GET','/api/manage/network')['network']
  def record():
   with sqlite3.connect(fixture/'gallery.sqlite')as db:return db.execute("SELECT value FROM site_settings WHERE name='network.policy'").fetchone()[0]
  def remove_bans():
   with sqlite3.connect(fixture/'gallery.sqlite')as db:db.execute('DELETE FROM ip_bans')
  def reset():
   # Fixture-local recovery deliberately demonstrates old code could lock out the
   # administrator. No production runtime is accepted or opened by this script.
   with sqlite3.connect(fixture/'gallery.sqlite')as db:db.execute("UPDATE site_settings SET value=? WHERE name='network.policy'",(json.dumps(empty,separators=(',',':')),))
   remove_bans()
  future=(dt.datetime.now(dt.timezone.utc)+dt.timedelta(days=1)).strftime('%Y-%m-%dT%H:%M:%SZ')
  cases=[('198.51.100.5','198.51.100.5',None),('198.51.100.6','198.51.100.6',future),('2001:db8::5','2001:db8::5',None),('198.51.100.7','::ffff:198.51.100.7',None)]
  for ip,forwarded,expires in cases:
   reset();request(admin,'POST','/api/manage/ip-bans',{'ip':ip,'reason':'Synthetic own self-lockout regression','expires_at':expires},201)
   before=record();proposal={'trusted_proxies':['127.0.0.1/32'],'rules':[],'limits':[]}
   expected=200 if a.expect_vulnerable else 422
   request(admin,'PATCH','/api/manage/network',proposal,expected,{'X-Forwarded-For':forwarded})
   if a.expect_vulnerable:
    request(admin,'GET','/api/manage/network',status=403,headers={'X-Forwarded-For':forwarded});check(record()!=before,'Old code saved a policy that blocks its administrator')
   else:
    check(record()==before,'Rejected policy preserves the exact stored setting');request(admin,'GET','/api/manage/network',headers={'X-Forwarded-For':forwarded})
    proposal['rules']=[{'cidr':ip,'action':'allow'}]
    request(admin,'PATCH','/api/manage/network',proposal,422,{'X-Forwarded-For':forwarded});check(record()==before,'An allow rule cannot override an existing exact ban during save')
  report['groups'].append('Old code accepts proxy changes that make its administrator unreachable under permanent/future IPv4, IPv6 and IPv4-mapped exact bans' if a.expect_vulnerable else 'Active permanent/future IPv4, IPv6 and IPv4-mapped legacy bans are evaluated against the proposed proxy-resolved administrator address; rejected saves are atomic and allow rules cannot bypass the exact ban')
  for ip in ['198.51.100.20','2001:db8::20']:
   reset();request(admin,'POST','/api/manage/ip-bans',{'ip':ip,'reason':'Synthetic expired ban','expires_at':future},201)
   # Simulate the normal passage of time on this fixture's existing ban. The
   # create API correctly rejects already-expired timestamps.
   with sqlite3.connect(fixture/'gallery.sqlite')as db:db.execute('UPDATE ip_bans SET expires_at=? WHERE ip=?',('2000-01-01T00:00:00Z',ip))
   request(admin,'PATCH','/api/manage/network',{'trusted_proxies':['127.0.0.1/32']},headers={'X-Forwarded-For':ip})
   request(admin,'GET','/api/manage/network',headers={'X-Forwarded-For':ip})
  report['groups'].append('Expired IPv4 and IPv6 exact bans do not falsely prevent a legitimate trusted-proxy change')
  reset();banned='203.0.113.40';request(admin,'POST','/api/manage/ip-bans',{'ip':banned,'reason':'Synthetic other source'},201)
  request(admin,'PATCH','/api/manage/network',{'trusted_proxies':['127.0.0.1/32'],'rules':[{'cidr':banned,'action':'allow'}]})
  request(admin,'GET','/api/manage/network');request(admin,'GET','/api/session',status=403,headers={'X-Forwarded-For':banned})
  report['groups'].append('A safe administrator can still change proxies, while another exactly banned address stays forbidden even under an allow rule')
 report['temporary_server_and_data_removed']=not fixture.exists();check(report['temporary_server_and_data_removed'],'The owned temporary HTTP service and runtime are cleaned');report['ok']=True
except Exception as e:report['failure']=str(e);raise
finally:
 os.environ.clear();os.environ.update(saved);report['checks']=checks;report['group_count']=len(report['groups']);(out/'report.json').write_text(json.dumps(report,indent=2)+'\n');print(json.dumps({'ok':report['ok'],'baseline':a.expect_vulnerable,'groups':report['group_count'],'checks':len(checks),'report':str(out/'report.json')}))
