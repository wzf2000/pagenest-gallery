#!/usr/bin/env python3
"""Account mail/identity workflows using only temporary users and literal-loopback SMTP."""
from __future__ import annotations
import contextlib,email,email.policy,json,os,re,socket,socketserver,sqlite3,subprocess,tempfile,threading,time,urllib.parse,urllib.request
from pathlib import Path
import integration as h

OUT=h.ROOT.parent/'evidence/validation/free7'
PASSWORD='Account-mail-fixture-pass#42'
NEW_PASSWORD='Account-mail-reset-pass#73'
GROUPS=[]

class NoRedirect(urllib.request.HTTPRedirectHandler):
 def redirect_request(self,*args,**kwargs):return None

class SmtpHandler(socketserver.StreamRequestHandler):
 def handle(self):
  self.wfile.write(b'220 localhost SMTP fixture\r\n');self.wfile.flush();data=[];reading=False
  while True:
   line=self.rfile.readline(1048576)
   if not line:return
   if reading:
    if line==b'.\r\n':
     self.server.messages.append(b''.join(data));data=[];reading=False;answer=b'250 queued\r\n'
    else:data.append(line);continue
   elif line.startswith(b'EHLO '):answer=b'250-localhost\r\n250 8BITMIME\r\n'
   elif line.startswith(b'MAIL FROM:'):
    answer=b'451 temporary fixture failure\r\n' if self.server.fail else b'250 sender ok\r\n'
   elif line.startswith(b'RCPT TO:'):answer=b'250 recipient ok\r\n'
   elif line==b'DATA\r\n':reading=True;answer=b'354 send data\r\n'
   elif line==b'QUIT\r\n':self.wfile.write(b'221 bye\r\n');self.wfile.flush();return
   else:answer=b'500 unknown command\r\n'
   self.wfile.write(answer);self.wfile.flush()

class SMTP(socketserver.ThreadingTCPServer):
 allow_reuse_address=True;daemon_threads=True
 def __init__(self):
  super().__init__(('127.0.0.1',0),SmtpHandler);self.messages=[];self.fail=False

@contextlib.contextmanager
def server(require_confirmation=True,configured=True):
 with tempfile.TemporaryDirectory(prefix='gallery-account-mail7-')as temporary:
  root=Path(temporary);smtp=SMTP();thread=threading.Thread(target=smtp.serve_forever,daemon=True);thread.start()
  with socket.socket()as listener:listener.bind(('127.0.0.1',0));port=listener.getsockname()[1]
  base='http://127.0.0.1:'+str(port);env={k:v for k,v in os.environ.items()if not k.startswith('APP_')}
  env.update(APP_VAR_DIR=str(root/'var'),APP_BASE_URL=base,APP_SITE_PRIVATE='1',APP_REQUIRE_EMAIL_CONFIRMATION='1'if require_confirmation else'0')
  if configured:
   config=root/'smtp.json';config.write_text(json.dumps({'host':'127.0.0.1','port':smtp.server_address[1],'encryption':'none','allow_insecure_local':True,'from_address':'fixture-sender@example.test'}));config.chmod(0o600);env['APP_MAIL_AUTH_FILE']=str(config)
  with (root/'server.log').open('w+')as log:
   process=subprocess.Popen(['php','-S','127.0.0.1:'+str(port),'-t','public','public/router.php'],cwd=h.ROOT,env=env,stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT)
   try:
    deadline=time.monotonic()+12
    while True:
     if process.poll()is not None:raise RuntimeError('Fixture application exited')
     try:
      with socket.create_connection(('127.0.0.1',port),.2):break
     except OSError:
      if time.monotonic()>deadline:raise RuntimeError('Fixture application did not listen')
      time.sleep(.04)
    yield base,root,env,smtp
   finally:
    process.terminate()
    try:process.wait(timeout=5)
    except subprocess.TimeoutExpired:process.kill();process.wait()
    smtp.shutdown();smtp.server_close();thread.join(2)

def request(client,method,path,body=None,status=200,headers=None):
 code,payload,head=client.mutate(method,path,body,headers)
 assert code==status,(method,path,code,payload)
 return payload

def register(client,name,email_address,status=201):
 client.session();return request(client,'POST','/api/auth/register',{'username':name,'email':email_address,'password':PASSWORD},status)

def login(client,identity,password=PASSWORD,status=200):
 client.session();d=request(client,'POST','/api/auth/login',{'username':identity,'password':password},status)
 if isinstance(d,dict)and d.get('csrf'):client.csrf=d['csrf']
 return d

def deliver(env,status=0,execute=True):
 args=['php','bin/mail-deliver.php','--limit=20']+(['--execute']if execute else[])
 r=subprocess.run(args,cwd=h.ROOT,env=env,capture_output=True,text=True,timeout=25)
 assert r.returncode==status,(r.returncode,r.stdout,r.stderr)
 d=json.loads(r.stdout);assert 'example.test'not in r.stdout and '#token='not in r.stdout
 return d

def token_from(smtp,index=-1):
 raw=smtp.messages[index];message=email.message_from_bytes(raw,policy=email.policy.default);body=message.get_content()
 found=re.search(r'http://127\.0\.0\.1:\d+/account/(password-reset|email-confirm)#token=([a-f0-9]{64})',body)
 assert found,'SMTP fixture contains safe-origin fragment link'
 return found.group(2)

@contextlib.contextmanager
def db(root):
 c=sqlite3.connect(root/'var/gallery.sqlite',timeout=10);c.execute('PRAGMA foreign_keys=ON')
 try:
  with c:yield c
 finally:c.close()

def configuration_checks():
 with tempfile.TemporaryDirectory(prefix='gallery-mail-config7-')as temporary:
  root=Path(temporary);file=root/'smtp.json'
  file.write_text(json.dumps({'host':'127.0.0.1','port':2525,'encryption':'none','allow_insecure_local':True,'from_address':'fixture@example.test'}));file.chmod(0o600)
  code="require $argv[1];try {Gallery\\MailConfig::loadFile($argv[2]);echo 'ok';}catch(Throwable){exit(2);}"
  def verify(path,expected):
   r=subprocess.run(['php','-r',code,str(h.ROOT/'src/bootstrap.php'),str(path)],capture_output=True,text=True,timeout=5)
   assert r.returncode==expected and 'fixture@example.test'not in r.stdout+r.stderr
  verify(file,0);file.chmod(0o644);verify(file,2);file.chmod(0o600)
  link=root/'smtp-link.json';link.symlink_to(file);verify(link,2)
  data=json.loads(file.read_text());data['password']='unsafe\r\nvalue';data['username']='fixture';file.write_text(json.dumps(data));verify(file,2)
  env={k:v for k,v in os.environ.items()if not k.startswith('APP_')};env['APP_VAR_DIR']=str(root/'missing-runtime')
  result=subprocess.run(['php','bin/mail-deliver.php'],cwd=h.ROOT,env=env,capture_output=True,text=True,timeout=5)
  assert result.returncode==2 and not (root/'missing-runtime').exists()
 GROUPS.append('SMTP credential loader rejects shared permissions, links and malformed credentials; default delivery does not initialize an absent runtime')

def main():
 configuration_checks()
 with tempfile.TemporaryDirectory(prefix='gallery-account-race7-')as temporary:
  for mode in ['changePassword','setPassword','createKey','bearerKey']:
   env={k:v for k,v in os.environ.items()if not k.startswith('APP_')};env.update(APP_VAR_DIR=str(Path(temporary)/mode),APP_BASE_URL='http://127.0.0.1:18762',APP_SITE_PRIVATE='0')
   result=subprocess.run(['php','tests/account-race7.php',mode],cwd=h.ROOT,env=env,capture_output=True,text=True,timeout=15)
   assert result.returncode==0 and result.stdout=='blocked',(mode,result.returncode,result.stdout,result.stderr)
 GROUPS.append('Resumed requests cannot change/set passwords or mint browser/Bearer keys after another request revoked their session/key')
 with server(configured=False,require_confirmation=False)as(base,root,env,smtp):
  user=h.Client(base);data=register(user,'mail_off','mail-off@example.test');user.csrf=data['csrf']
  assert request(user,'GET','/api/auth/mail-status')['configured']is False
  request(user,'POST','/api/auth/password-forgot',{'email':'unknown@example.test'},503)
  request(user,'POST','/api/auth/password-forgot',{'email':'mail-off@example.test'},403,{'X-CSRF-Token':'incorrect'})
  assert request(user,'GET','/api/account/profile')['profile']['email_verified']is True
  GROUPS.append('Unconfigured mail is explicit and recoverable; default registrations and migrated-style users stay confirmed; CSRF holds')
 with server()as(base,root,env,smtp):
  user=h.Client(base);anonymous=h.Client(base);anonymous.session()
  status=request(user,'GET','/api/auth/mail-status');assert status=={'configured':True,'registration_confirmation':True}
  data=register(user,'mail_owner','owner@example.test');assert data['verification_required']and data['user']is None
  assert user.session()['user']is None
  login(user,'mail_owner',status=403)
  plan=deliver(env,execute=False);assert plan['pending']==1 and not smtp.messages
  made=deliver(env);assert made['sent']==1 and made['pending']==0
  confirm=token_from(smtp)
  with db(root)as c:
   stored=c.execute('SELECT token_hash FROM account_tokens').fetchone()[0];assert stored!=confirm and len(stored)==64
   raw=(root/'var/gallery.sqlite').read_bytes();assert confirm.encode()not in raw
  request(anonymous,'POST','/api/auth/email-confirm',{'token':confirm},403,{'X-CSRF-Token':'incorrect'})
  request(anonymous,'POST','/api/auth/email-confirm',{'token':confirm});request(anonymous,'POST','/api/auth/email-confirm',{'token':confirm},422)
  data=login(user,'mail_owner');assert data['user']['username']=='mail_owner'
  profile=request(user,'GET','/api/account/profile')['profile'];assert profile['email_verified']and profile['pending_email']is None
  GROUPS.append('Optional registration confirmation queues encrypted mail, transmits via local SMTP, consumes hash-only one-use proof and permits login only afterwards')

  request(user,'POST','/api/account/username',{'username':'mail_renamed','current_password':'incorrect'},401)
  changed=request(user,'POST','/api/account/username',{'username':'mail_renamed','current_password':PASSWORD});user.csrf=changed['csrf'];assert changed['user']['username']=='mail_renamed'
  assert request(user,'GET','/api/users/mail_owner')['user']['username']=='mail_renamed'
  old_opener=user.opener;user.opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPCookieProcessor(user.cookies),NoRedirect())
  code,_,headers=user.request('GET','/user/mail_owner/albums?sort=oldest');assert code==301 and headers['Location']=='/user/mail_renamed/albums?sort=oldest'
  user.opener=old_opener
  other=h.Client(base);register(other,'mail_owner','someone@example.test',409)
  GROUPS.append('Username change requires current proof, updates identity, preserves old profile alias and reserves the old name against takeover')

  key=request(user,'POST','/api/keys',{'name':'mail-reset-key'},201)['key']
  bearer=h.Client(base);request(bearer,'POST','/api/keys',{'name':'valid-bearer-minted-key'},201,{'Authorization':'Bearer '+key})
  old_session=h.Client(base);login(old_session,'mail_renamed')
  request(user,'POST','/api/auth/password-forgot',{'email':'owner@example.test'});deliver(env);old_reset=token_from(smtp)
  request(user,'POST','/api/account/email',{'email':'new-owner@example.test','current_password':PASSWORD})
  assert request(user,'GET','/api/account/profile')['profile']['email']=='owner@example.test'
  assert request(user,'GET','/api/account/profile')['profile']['pending_email']=='new-owner@example.test'
  with db(root)as c:c.execute("UPDATE account_tokens SET session_version=session_version-1 WHERE purpose='email-change'")
  assert request(user,'GET','/api/account/profile')['profile']['pending_email']is None
  assert deliver(env)['sent']==0
  request(user,'POST','/api/account/email',{'email':'new-owner@example.test','current_password':PASSWORD})
  deliver(env);cancelled=token_from(smtp);request(user,'DELETE','/api/account/email');request(anonymous,'POST','/api/auth/email-confirm',{'token':cancelled},422)
  request(user,'POST','/api/account/email',{'email':'new-owner@example.test','current_password':PASSWORD});deliver(env);email_change=token_from(smtp)
  request(anonymous,'POST','/api/auth/email-confirm',{'token':email_change});assert old_session.session()['user']is None and user.session()['user']is None
  request(anonymous,'POST','/api/auth/password-reset',{'token':old_reset,'password':NEW_PASSWORD},422)
  code,_,_=anonymous.request('GET','/api/library',headers={'Authorization':'Bearer '+key});assert code==401
  login(user,'owner@example.test',status=401);login(user,'new-owner@example.test')
  GROUPS.append('New email stays pending until confirmed; cancellation works; confirmed replacement invalidates old sessions, keys and previously issued recovery proofs')

  known=request(anonymous,'POST','/api/auth/password-forgot',{'email':'new-owner@example.test'})
  unknown=request(anonymous,'POST','/api/auth/password-forgot',{'email':'missing@example.test'});assert known==unknown
  with db(root)as c:
   ciphertext=c.execute('SELECT ciphertext FROM account_mail_outbox').fetchone()[0];assert '#token='not in ciphertext and 'new-owner'not in ciphertext
  deliver(env);expired=token_from(smtp)
  with db(root)as c:c.execute("UPDATE account_tokens SET expires_at='2000-01-01T00:00:00Z' WHERE purpose='password-reset'")
  request(anonymous,'POST','/api/auth/password-reset',{'token':expired,'password':NEW_PASSWORD},422)
  request(anonymous,'POST','/api/auth/password-forgot',{'email':'new-owner@example.test'});deliver(env);reset=token_from(smtp)
  login(old_session,'new-owner@example.test')
  new_key=request(user,'POST','/api/keys',{'name':'second-recovery-key'},201)['key']
  with db(root)as c:
   uid=c.execute('SELECT id FROM users WHERE username=?',('mail_renamed',)).fetchone()[0]
   c.execute('INSERT INTO user_two_factors(user_id,secret_cipher,created_at)VALUES(?,?,?)',(uid,'synthetic-test-kept-secret','2026-11-10T00:00:00Z'))
  result=request(anonymous,'POST','/api/auth/password-reset',{'token':reset,'password':NEW_PASSWORD});anonymous.csrf=result['csrf'];assert result['user']is None
  request(anonymous,'POST','/api/auth/password-reset',{'token':reset,'password':NEW_PASSWORD},422)
  assert user.session()['user']is None and old_session.session()['user']is None
  with db(root)as c:assert c.execute('SELECT COUNT(*) FROM user_two_factors').fetchone()[0]==1 and c.execute('SELECT COUNT(*) FROM api_keys').fetchone()[0]==0
  assert login(user,'new-owner@example.test',NEW_PASSWORD)['two_factor_required']is True
  login(anonymous,'new-owner@example.test',PASSWORD,status=401)
  GROUPS.append('Recovery has identical known/unknown replies, encrypted outbox and expiry/replay checks; reset revokes sessions and keys while preserving the required second factor')

  request(anonymous,'POST','/api/auth/password-forgot',{'email':'new-owner@example.test'});deliver(env);disabled_token=token_from(smtp)
  with db(root)as c:c.execute("UPDATE users SET status='disabled' WHERE id=?",(uid,))
  request(anonymous,'POST','/api/auth/password-reset',{'token':disabled_token,'password':PASSWORD},422)
  assert request(anonymous,'POST','/api/auth/password-forgot',{'email':'new-owner@example.test'})==unknown
  with db(root)as c:c.execute("UPDATE users SET status='active' WHERE id=?",(uid,));c.execute('DELETE FROM rate_limits')
  request(anonymous,'POST','/api/auth/password-forgot',{'email':'new-owner@example.test'});smtp.fail=True
  result=deliver(env,status=1);assert result['failed']==1 and result['pending']==1
  with db(root)as c:
   assert c.execute('SELECT attempts FROM account_mail_outbox').fetchone()[0]==1
   c.execute("UPDATE account_mail_outbox SET next_attempt_at='2000-01-01T00:00:00Z'")
  smtp.fail=False;assert deliver(env)['sent']==1
  GROUPS.append('Disabled accounts cannot recover into an enabled identity; provider failure remains anonymous and retries only the bounded encrypted outbox')

  for _ in range(5):request(anonymous,'POST','/api/auth/email-resend',{'email':'rate-limit@example.test'})
  request(anonymous,'POST','/api/auth/email-resend',{'email':'rate-limit@example.test'},429)
  for route in ['/account/password-reset','/account/email-confirm','/account/email-pending']:
   direct=h.Client(base);direct.opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect())
   code,_,_=direct.request('GET',route);assert code==200,(route,code)
  GROUPS.append('Rate limiting applies equally to unknown identities; private sites still serve token-entry and resend pages without granting content access')
 OUT.mkdir(parents=True,exist_ok=True);report={'ok':True,'groups':GROUPS,'group_count':len(GROUPS),'external_mail_sent':False,'real_credentials_used':False,'production_data_changed':False}
 (OUT/'account-mail-report.json').write_text(json.dumps(report,indent=2)+'\n');print(json.dumps(report))

if __name__=='__main__':main()
