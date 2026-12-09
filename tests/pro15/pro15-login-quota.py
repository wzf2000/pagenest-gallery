#!/usr/bin/env python3
"""Synthetic Pro login quota regression: no production files, cloud or mail."""
from __future__ import annotations
import argparse,base64,contextlib,hashlib,hmac,http.cookiejar,json,os,shutil,socket,sqlite3,struct,subprocess,tempfile,time,urllib.error,urllib.request
from pathlib import Path

PASSWORD='Synthetic-pro15-password#2026'
CHECKS=[]
def check(value,label):
    if not value:raise AssertionError(label)
    CHECKS.append(label)

class Client:
    def __init__(self,base):
        self.base=base;self.csrf='';self.cookies=http.cookiejar.CookieJar()
        self.opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPCookieProcessor(self.cookies))
    def call(self,method,path,data=None):
        assert path.startswith('/api/')
        headers={'Accept':'application/json'}
        if data is not None:headers['Content-Type']='application/json';data=json.dumps(data).encode()
        if method!='GET':headers['X-CSRF-Token']=self.csrf
        request=urllib.request.Request(self.base+path,data=data,headers=headers,method=method)
        try:response=self.opener.open(request,timeout=20)
        except urllib.error.HTTPError as error:response=error
        with response:return response.status,json.loads(response.read()),dict(response.headers)
    def session(self):
        status,body,_=self.call('GET','/api/session');check(status==200,'Synthetic session is readable');self.csrf=body['csrf'];return body
    def login(self,name,password='wrong synthetic password'):
        return self.call('POST','/api/auth/login',{'username':name,'password':password})

@contextlib.contextmanager
def server(root):
    temporary=Path(tempfile.mkdtemp(prefix='pro15-login-quota-'));runtime=temporary/'runtime'
    process=None
    try:
        with socket.socket()as listener:listener.bind(('127.0.0.1',0));port=listener.getsockname()[1]
        base='http://127.0.0.1:'+str(port)
        environment={k:v for k,v in os.environ.items()if not k.startswith('APP_')and k.lower()not in ('http_proxy','https_proxy','all_proxy')}
        environment.update(NO_PROXY='*',no_proxy='*',APP_VAR_DIR=str(runtime),APP_BASE_URL=base,APP_SITE_PRIVATE='0',APP_HOME_MODE='gallery',APP_REQUIRE_EMAIL_CONFIRMATION='0',APP_STORAGE_DRIVER='local',APP_STORAGE_PROFILE='local',APP_STORAGE_PROFILES='{}',APP_STORAGE_AUTH_FILE='',APP_MAIL_AUTH_FILE='',APP_GITHUB_AUTH_FILE='',APP_CAPTCHA_AUTH_FILE='',APP_MEDIA_ORIGINS='{}',APP_FEATURES=json.dumps({'remote_uploads':False,'github_login':False,'video_uploads':False}))
        php=os.environ.get('PHP_BIN') or shutil.which('php') or 'php'
        with (temporary/'server.log').open('wb')as log:
            process=subprocess.Popen([php,'-d','memory_limit=384M','-d','allow_url_fopen=0','-d','disable_functions=curl_init,curl_exec,curl_multi_init,fsockopen,pfsockopen,stream_socket_client,socket_create,mail','-S','127.0.0.1:'+str(port),'-t','public','public/router.php'],cwd=root,env=environment,stdin=subprocess.DEVNULL,stdout=log,stderr=subprocess.STDOUT)
        opener=urllib.request.build_opener(urllib.request.ProxyHandler({}));deadline=time.monotonic()+15
        while True:
            if process.poll()is not None:raise RuntimeError('Synthetic PHP service failed to start')
            try:
                with opener.open(base+'/api/health',timeout=.3)as response:
                    if response.status==200:break
            except (OSError,urllib.error.URLError):
                if time.monotonic()>deadline:raise RuntimeError('Synthetic PHP readiness timed out')
                time.sleep(.05)
        yield base,runtime
    finally:
        if process and process.poll()is None:
            process.terminate()
            try:process.wait(timeout=5)
            except subprocess.TimeoutExpired:process.kill();process.wait(timeout=5)
        shutil.rmtree(temporary)

def register(client,name):
    client.session();status,body,_=client.call('POST','/api/auth/register',{'username':name,'email':name+'@example.invalid','password':PASSWORD})
    check(status==201,'Synthetic user registration succeeds');client.csrf=body['csrf'];return body['user']

def run(args):
    root=Path(args.root).resolve();check(str(root).startswith(('/tmp/img-wzf-pro15','/tmp/pro15-')) and '/private/' not in str(root),'Only independent Pro15 temporary source is accepted; production is forbidden');check((root/'src/Modules/AuthModule.php').is_file(),'Complete application source is available')
    report={'format':'pro15-login-quota-v1','ok':False,'synthetic_only':True,'production_or_cloud_requests':0,'messages_sent':0,'groups':[],'checks':CHECKS,'baseline_reproduction':args.baseline}
    runtime_path=None
    try:
        with server(root)as(base,runtime):
            runtime_path=runtime;dbfile=runtime/'gallery.sqlite'
            admin,target,other,mfa=[Client(base)for _ in range(4)]
            admin_user=register(admin,'Quota_Admin');target_user=register(target,'Quota_Target');other_user=register(other,'Quota_Other');mfa_user=register(mfa,'Quota_Mfa')
            with sqlite3.connect(dbfile)as db:db.execute("UPDATE users SET role='admin'WHERE id=?",(admin_user['id'],))
            admin.session()
            def policy(limits):
                status,_,_=admin.call('PATCH','/api/manage/network',{'limits':limits});check(status==200,'Administrator can configure the synthetic login quota')
                with sqlite3.connect(dbfile)as db:db.execute('DELETE FROM rate_limits')
            def account(maximum):policy([{'action':'login','scope':'account','window':'hour','maximum':maximum}])
            def guest():
                value=Client(base);value.session();return value
            def bucket_rows():
                with sqlite3.connect(dbfile)as db:return db.execute("SELECT bucket,attempts FROM rate_limits WHERE bucket LIKE 'network-rate:login:account:%'").fetchall()

            account(1);caller=guest();first=caller.login('Quota_Target');second=caller.login('quota_target@example.invalid')
            check(first[0]==401,'Wrong password receives the generic authentication failure')
            if args.baseline:
                check(second[0]==401,'Baseline reproduces separate username and email quotas')
                check(len(bucket_rows())==2,'Baseline consumes two account quota buckets for one user')
                report['groups'].append('Unpatched application accepts one attempt under each alias despite a single-account maximum of one')
                report['observed_statuses']=[first[0],second[0]];report['ok']=True;return report
            check(second[0]==429,'Username and email share the same Pro account quota')
            check(1<=int(second[2].get('Retry-After','0'))<=3600,'Shared quota returns a bounded retry time')
            rows=bucket_rows();expected='network-rate:login:account:hour:'+hashlib.sha256(target_user['id'].encode()).hexdigest()
            check(rows==[(expected,1)],'Known login aliases reserve only their stable user ID bucket')
            report['groups'].append('Username and email login identities share one atomic user-ID quota and Retry-After')

            account(2);caller=guest();statuses=[caller.login(value)[0]for value in ['quota_target','QUOTA_TARGET@EXAMPLE.INVALID','Quota_Target']]
            check(statuses==[401,401,429],'Existing case-insensitive username and email semantics retain one quota')
            check(bucket_rows()==[(expected,2)],'Case variants cannot create extra account buckets')
            report['groups'].append('Existing username/email case semantics remain unchanged without alias quota multiplication')

            account(1);caller=guest();unknown=caller.login('missing_quota_user');known=caller.login('Quota_Target')
            check(unknown[0]==known[0]==401 and unknown[1]==known[1],'Unknown and known wrong-password attempts expose the same authentication response')
            check(caller.login('missing_quota_user')[0]==429,'Unknown names retain their own bounded quota')
            check(caller.login('another_missing_user')[0]==401,'Independent unknown names do not consume another unknown identity')
            report['groups'].append('Unknown names keep generic dummy-password failures and a separate bounded namespace')

            account(1);caller=guest();check(caller.login(target_user['id'])[0]==401,'A public user ID is still an unknown login name')
            check(caller.login('Quota_Target')[0]==401,'Unknown input equal to a public ID cannot exhaust the real account quota')
            check(len(bucket_rows())==2 and any(row[0]==expected for row in bucket_rows()),'Resolved IDs and unknown-name quotas cannot collide')
            report['groups'].append('Public-ID-shaped unknown login input is isolated from the resolved account namespace')

            policy([{'action':'login','scope':'ip','window':'hour','maximum':1},{'action':'login','scope':'account','window':'hour','maximum':3}]);caller=guest()
            check(caller.login('Quota_Target')[0]==401,'The first IP-limited login attempt is evaluated normally')
            denied=caller.login('Quota_Other');check(denied[0]==429,'Existing Pro IP quota still blocks attempts across target accounts')
            with sqlite3.connect(dbfile)as db:
                count=db.execute("SELECT COUNT(*)FROM rate_limits WHERE bucket LIKE 'network-rate:login:account:%'").fetchone()[0]
            check(count==1,'Failed multi-window reservation does not partially consume another account quota')
            report['groups'].append('IP quota remains independent and multi-window reservation rollback stays atomic')

            account(5);caller=guest();old_csrf=caller.csrf
            check(caller.login('quota_target@example.invalid','incorrect')[0]==401,'Canonical quota does not skip password verification')
            status,body,_=caller.login('quota_target@example.invalid',PASSWORD)
            check(status==200 and body['user']['id']==target_user['id'],'A valid email and password still establish the expected user')
            check(body['csrf']!=old_csrf,'Successful password login still rotates the browser CSRF token')
            check(caller.call('POST','/api/auth/logout',{})[0]==403,'The pre-login CSRF token cannot mutate the authenticated session')
            caller.csrf=body['csrf'];check(caller.call('POST','/api/auth/logout',{})[0]==200,'The new authenticated CSRF token remains valid')
            report['groups'].append('Password checking, account identity, session regeneration and CSRF rotation remain intact')

            policy([]);caller=guest();statuses=[caller.login('Quota_Other')[0]for _ in range(11)]
            check(statuses==[401]*10+[429],'Existing fixed login-user-IP hard limit remains effective when Pro quotas are disabled')
            report['groups'].append('The original login-user-IP hard limit is retained independently of optional Pro policy')

            account(2)
            status,body,_=mfa.call('POST','/api/account/two-factor/setup',{'current_password':PASSWORD});check(status==200,'Synthetic account can prepare its MFA device')
            secret=base64.b32decode(body['secret']+'='*((8-len(body['secret'])%8)%8));counter=int(time.time())//30;mac=hmac.new(secret,struct.pack('>Q',counter),hashlib.sha1).digest();offset=mac[-1]&15;code=str((struct.unpack('>I',mac[offset:offset+4])[0]&0x7fffffff)%1000000).zfill(6)
            status,body,_=mfa.call('POST','/api/account/two-factor/enable',{'code':code});check(status==200,'Synthetic account can enable MFA without external services');mfa.csrf=body['csrf']
            caller=guest();check(caller.login('Quota_Mfa')[0]==401,'MFA account wrong password still fails before the challenge')
            status,body,_=caller.login('quota_mfa@example.invalid',PASSWORD)
            check(status==200 and body.get('two_factor_required')is True and body.get('user')is None and body.get('next')=='/account/two-factor','A valid MFA password only creates the existing pending challenge')
            caller.csrf=body['csrf'];check(caller.session()['user']is None,'Canonical quota cannot establish an authenticated session before MFA')
            check(caller.login('Quota_Mfa',PASSWORD)[0]==429,'Username and email also share quota while MFA is pending')
            report['groups'].append('MFA-required logins preserve their pending challenge and share alias limits without granting a session')
            with sqlite3.connect(dbfile)as db:
                check(db.execute('PRAGMA integrity_check').fetchone()[0]=='ok'and not db.execute('PRAGMA foreign_key_check').fetchall(),'Synthetic database integrity and foreign keys remain valid')
            report['ok']=True
    except Exception as error:
        report['failure']=type(error).__name__+': '+str(error)
    finally:
        report['temporary_server_and_data_removed']=runtime_path is None or not runtime_path.exists()
    return report

def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--root',default=os.environ.get('PRO15_ROOT',str(Path(__file__).resolve().parents[2])));parser.add_argument('--output',default='/tmp/evidence/validation/pro15/backend-r06/report.json');parser.add_argument('--baseline',action='store_true');args=parser.parse_args()
    destination=Path(args.output).resolve();assert str(destination).startswith('/tmp/evidence/validation/pro15/')and destination.suffix=='.json';destination.parent.mkdir(parents=True,exist_ok=True)
    report=run(args);destination.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n');destination.chmod(0o600)
    print(json.dumps({'ok':report['ok'],'baseline':args.baseline,'groups':len(report['groups']),'checks':len(CHECKS),'temporary_server_and_data_removed':report['temporary_server_and_data_removed'],'report':str(destination),'failure':report.get('failure')}));return 0 if report['ok']else 1
if __name__=='__main__':raise SystemExit(main())
