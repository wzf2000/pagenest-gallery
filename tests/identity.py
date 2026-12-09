#!/usr/bin/env python3
"""GitHub authorization workflows with a test-only, injected fixed-host transport."""
from __future__ import annotations
import contextlib,json,os,secrets,socket,subprocess,tempfile,time,urllib.parse,urllib.request
from pathlib import Path
import integration as h

OUT=h.ROOT.parent/'evidence/validation/phase5'
CHECKS=[]
PASSWORD='Example-test-password#42'

class NoRedirect(urllib.request.HTTPRedirectHandler):
 def redirect_request(self,*args,**kwargs): return None

def client(base):
 c=h.Client(base)
 c.opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPCookieProcessor(c.cookies),NoRedirect())
 return c

def req(c,method,path,body=None,status=200,headers=None):
 code,data,returned=c.mutate(method,path,body,headers)
 assert code==status,(method,path,code,data)
 return data,returned

def start(c,mode='login',next='/mine'):
 data,_=req(c,'POST','/api/auth/github/start',{'mode':mode,'next':next})
 url=urllib.parse.urlparse(data['url']);q=urllib.parse.parse_qs(url.query)
 assert url.scheme=='https' and url.netloc=='github.com' and url.path=='/login/oauth/authorize'
 assert q['code_challenge_method']==['S256'] and len(q['code_challenge'][0])==43
 assert 'repo' not in q['scope'][0] and 'user:email' in q['scope'][0]
 return q['state'][0]

def callback(c,state,code='new',status=303,error=None):
 data,headers=req(c,'GET','/auth/github/callback?'+urllib.parse.urlencode({'state':state,'code':code}),status=status)
 if error: assert urllib.parse.parse_qs(urllib.parse.urlparse(headers['Location']).query).get('oauth_error')==[error],headers['Location']
 return data,headers

@contextlib.contextmanager
def server():
 with tempfile.TemporaryDirectory(prefix='gallery-identity-') as temporary:
  root=Path(temporary)
  with socket.socket() as listener:
   listener.bind(('127.0.0.1',0));port=listener.getsockname()[1]
  base=f'http://127.0.0.1:{port}'
  env=dict(os.environ,APP_VAR_DIR=str(root/'var'),APP_BASE_URL=base,APP_SITE_PRIVATE='0',APP_GITHUB_CLIENT_ID='fixture-client',APP_GITHUB_CLIENT_SECRET='fixture-secret',APP_SECRET_KEY=secrets.token_hex(32))
  with (root/'server.log').open('w+') as log:
   process=subprocess.Popen(['php','-S',f'127.0.0.1:{port}','-t','public','tests/fixtures/identity-router.php'],cwd=h.ROOT,env=env,stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT)
   try:
    deadline=time.monotonic()+10
    while True:
     try:
      with socket.create_connection(('127.0.0.1',port),.2): break
     except OSError:
      if process.poll() is not None or time.monotonic()>deadline:
       log.seek(0);raise RuntimeError(log.read())
      time.sleep(.05)
    yield base,root
   finally:
    process.terminate()
    try:process.wait(timeout=5)
    except subprocess.TimeoutExpired: process.kill();process.wait()

def main():
 with server() as (base,root):
  gh=client(base);gh.session()
  data,_=req(gh,'GET','/api/auth/providers');assert data['github']['configured'] and data['github']['enabled']
  req(gh,'GET','/api/auth/github/start',status=405)
  req(gh,'POST','/api/auth/github/start',{},status=403,headers={'X-CSRF-Token':'bad'})
  state=start(gh);callback(gh,'incorrect',error='expired');callback(gh,state,error='expired')
  state=start(gh,next='https://evil.example/');_,headers=callback(gh,state);assert headers['Location']=='/'
  session=gh.session();assert session['user']['username']=='github-fixture'
  assert session['user']['display_name']=='GitHub 测试身份'
  callback(gh,state,error='expired')
  connected,_=req(gh,'GET','/api/account/connections');assert connected['github']['connected'] and not connected['has_password']
  assert 'fixture-secret' not in json.dumps(connected) and 'access_token' not in json.dumps(connected)
  CHECKS.append('state/CSRF/PKCE and same-origin return paths; one-use callback creates a minimal GitHub account without exposing tokens')

  req(gh,'DELETE','/api/account/connections/github',{'current_password':PASSWORD},status=409)
  saved,_=req(gh,'POST','/api/account/password/set',{'password':PASSWORD});gh.csrf=saved['csrf'];assert saved['has_password']
  req(gh,'POST','/api/auth/logout',{});gh.session()
  login,_=req(gh,'POST','/api/auth/login',{'username':'github-fixture','password':PASSWORD});gh.csrf=login['csrf']
  req(gh,'DELETE','/api/account/connections/github',{'current_password':'wrong-password'},status=401)
  req(gh,'DELETE','/api/account/connections/github',{'current_password':PASSWORD})
  connected,_=req(gh,'GET','/api/account/connections');assert not connected['github']['connected'] and connected['has_password']
  CHECKS.append('GitHub-only account cannot unlink its sole login; recently verified identity can set a local password, then unlink with the correct password')

  local=client(base);h.register(local,'local_identity')
  other=client(base);other.session();state=start(other);callback(other,state,'collision',error='email_conflict')
  assert other.session()['user'] is None
  state=start(local,'link','/settings/connections');_,headers=callback(local,state,'collision');assert headers['Location']=='/settings/connections'
  connections,_=req(local,'GET','/api/account/connections');assert connections['github']['connected']
  req(local,'POST','/api/auth/logout',{});local.session()
  state=start(local);callback(local,state,'collision');assert local.session()['user']['username']=='local_identity'
  state=start(local,'reauth','/settings/password');callback(local,state,'other',error='expired')
  state=start(local,'reauth','/settings/password');callback(local,state,'collision')
  req(local,'POST','/api/account/password/set',{'password':PASSWORD},status=409)
  CHECKS.append('verified email collision never auto-merges accounts; explicit linking and GitHub reauthentication preserve provider identity ownership')

  unverified=client(base);unverified.session();state=start(unverified);callback(unverified,state,'unverified',error='provider_error')
  assert unverified.session()['user'] is None
  switched=client(base);switched.session();state=start(switched);h.register(switched,'switch_identity')
  callback(switched,state,error='expired');assert switched.session()['user']['username']=='switch_identity'
  key,_=req(local,'POST','/api/keys',{'name':'identity-fixture'},status=201)
  req(client(base),'GET','/api/account/connections',status=400,headers={'Authorization':'Bearer '+key['key']})
  CHECKS.append('unverified email is refused, interrupted OAuth cannot replace a newly logged-in account, and connections reject bearer-token substitution')

 # Normal runtime remains disabled/unconfigured without secrets and never uses the fixture transport.
 with h.server() as (base,_):
  guest=h.Client(base);guest.session();providers,_=req(guest,'GET','/api/auth/providers')
  assert not providers['github']['configured']
  req(guest,'POST','/api/auth/github/start',{},status=503)
 with h.server({'github_login':False}) as (base,_):
  guest=h.Client(base);guest.session();req(guest,'POST','/api/auth/github/start',{},status=403)
 CHECKS.append('missing credentials and disabled module fail clearly; test transport is not reachable from the normal runtime')

if __name__=='__main__':
 OUT.mkdir(parents=True,exist_ok=True)
 report={'command':'python3 tests/identity.py','scope':'synthetic OAuth provider transport; no real GitHub credentials or external account changes','synthetic_data_only':True}
 try:
  main();report.update(ok=True,checks=CHECKS,cleanup='owned PHP processes and temporary SQLite/session files removed');print('PASS:',len(CHECKS),'focused GitHub identity workflows')
 except BaseException as error:
  report.update(ok=False,checks=CHECKS,error=repr(error));raise
 finally:(OUT/'identity-report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
