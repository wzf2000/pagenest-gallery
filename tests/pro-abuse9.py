#!/usr/bin/env python3
"""Focused opt-in abuse control HTTP checks; synthetic accounts and no CAPTCHA requests."""
from __future__ import annotations
import base64
import contextlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile

import integration as h

OUT=Path('/tmp/evidence/validation/phase9')
GROUPS=[]

def req(client,method,path,body=None,expected=200,headers=None):
    status,data,_=client.mutate(method,path,body,headers)
    assert status==expected,(method,path,status,data)
    return data

@contextlib.contextmanager
def env(config=None):
    before={key:value for key,value in os.environ.items() if key.startswith('APP_')}
    for key in before:os.environ.pop(key)
    if config is not None:os.environ['APP_CAPTCHA_AUTH_FILE']=str(config)
    try:yield
    finally:
        for key in list(os.environ):
            if key.startswith('APP_'):os.environ.pop(key)
        os.environ.update(before)

def roles(var,admin,manager):
    with sqlite3.connect(Path(var)/'gallery.sqlite')as db:
        db.execute("UPDATE users SET role='admin' WHERE id=?",(admin['id'],))
        db.execute("UPDATE users SET role='manager' WHERE id=?",(manager['id'],))

def main():
    with env(),h.server()as(base,var):
        admin,manager,member,guest=[h.Client(base)for _ in range(4)]
        owner=h.register(admin,'abuse_admin');second=h.register(manager,'abuse_manager');h.register(member,'abuse_member')
        roles(var,owner,second);admin.session();manager.session();guest.session()
        assert guest.request('PATCH','/api/auth/login',{})[0]==405
        state=req(admin,'GET','/api/manage/abuse')['abuse']
        assert state['captcha_enabled']is False and state['forbidden_words_enabled']is False and state['captcha_configured']is False
        site=req(guest,'GET','/api/site')['site']['abuse']
        assert 'forbidden_words'not in site and 'secret'not in json.dumps(site)
        for client,status in [(guest,401),(member,403),(manager,403)]:req(client,'GET','/api/manage/abuse',expected=status)
        key=req(admin,'POST','/api/keys',{'name':'Synthetic abuse key'},201)['key']
        req(guest,'GET','/api/manage/abuse',expected=400,headers={'Authorization':'Bearer '+key})
        req(admin,'PATCH','/api/manage/abuse',{'captcha_enabled':True},422)
        req(admin,'PATCH','/api/manage/abuse',{'forbidden_words_enabled':True},403,{'X-CSRF-Token':'wrong'})
        for patch in [{'captcha_actions':['login','login']},{'captcha_actions':['unknown']},{'forbidden_words':['']},{'forbidden_words':['a'*65]},{'forbidden_words':['x']*101},{'forbidden_words':['hello\nworld']},{'captcha_enabled':'yes'},{'endpoint':'https://example.invalid'}]:
            req(admin,'PATCH','/api/manage/abuse',patch,422)
        GROUPS.append('Disabled defaults are transparent; only browser administrators with CSRF configure bounded plain-word/action settings; missing credentials cannot be enabled')

        req(admin,'PATCH','/api/manage/abuse',{'forbidden_words_enabled':True,'forbidden_words':['Forbidden','禁用词','.*']})
        blocked=h.Client(base);blocked.session()
        req(blocked,'POST','/api/auth/register',{'username':'FORBIDDEN_user','email':'new@example.test','password':'Permitted-password-123'},422)
        registered=req(blocked,'POST','/api/auth/register',{'username':'clear_user','email':'forbidden@example.test','password':'ContainsForbidden-password#123'},201)
        blocked.csrf=registered['csrf']
        image=h.png()
        for fields in [{'title':'A forbidden title'},{'description':'包含禁用词'},{'tags[0]':'FORBIDDEN'}]:
            assert member.upload(image,fields)[0]==422
        media=h.successful_upload(member,image,{'title':'Allowed synthetic title'})[0]
        req(member,'PATCH','/api/images/'+media['id'],{'title':'FORBIDDEN edit'},422)
        assert req(member,'GET','/api/images/'+media['id'])['image']['title']=='Allowed synthetic title'
        req(member,'PATCH','/api/account/profile',{'bio':'forbidden biography'},422)
        req(member,'PATCH','/api/account/tags',{'tags':['forbidden profile tag']},422)
        req(blocked,'POST','/api/auth/logout');blocked.session()
        login=req(blocked,'POST','/api/auth/login',{'username':'clear_user','password':'ContainsForbidden-password#123'})
        blocked.csrf=login['csrf']
        GROUPS.append('Unicode/case-folded text checks block registration and manual media metadata without scanning passwords or email; blocked edits preserve prior data')

        userkey=req(member,'POST','/api/keys',{'name':'Synthetic legacy abuse key'},201)['key']
        source=base64.b64encode(image).decode()
        req(guest,'POST','/api/1/upload',{'source':source,'name':'forbidden v1'},422,{'Authorization':'Bearer '+userkey})
        req(guest,'POST','/json',{'action':'upload','source':source,'name':'forbidden anonymous'},422)
        req(member,'POST','/api/uploads',{'filename':'synthetic.png','size':len(image),'sha256':'0'*64,'fields':{'title':'FORBIDDEN resumable'}},422)
        req(member,'POST','/api/images/from-url',{'url':'https://example.invalid/no-request','description':'forbidden remote'},422)
        # Literal regexp metacharacters are plain text, never a wildcard scan.
        assert member.upload(image,{'title':'Ordinary text'})[0]==201
        assert member.upload(image,{'title':'Literal .* text'})[0]==422
        assert req(guest,'GET','/api/site')['site']['abuse']['forbidden_words_enabled']is True
        assert 'forbidden_words"'not in json.dumps(req(guest,'GET','/api/site')['site']['abuse'])
        GROUPS.append('Legacy URL/Base64 adapters, resumable creation and remote preflight share text restrictions; API key exemption never exempts words and regular-expression syntax is inert')

        with sqlite3.connect(Path(var)/'gallery.sqlite')as db:db.execute("UPDATE site_settings SET value='broken' WHERE name='abuse.policy'")
        req(guest,'GET','/api/health')
        assert req(guest,'GET','/api/site')['site']['abuse']['unavailable']is True
        req(blocked,'POST','/api/auth/login',{'username':'clear_user','password':'ContainsForbidden-password#123'},503)
        assert req(admin,'GET','/api/manage/abuse')['abuse']['unavailable']is True
        req(admin,'PATCH','/api/manage/abuse',{'forbidden_words_enabled':False},503)
        req(admin,'PATCH','/api/manage/abuse',{'captcha_enabled':False,'captcha_actions':['register','login','upload'],'captcha_bearer_exempt':True,'forbidden_words_enabled':False,'forbidden_words':[]})
        assert req(admin,'GET','/api/manage/abuse')['abuse']['unavailable']is False
        GROUPS.append('Corrupt policy fails protected mutations closed without locking health or admin repair; only a complete valid policy repairs the state')

    with tempfile.TemporaryDirectory(prefix='gallery-captcha-config-test-')as directory:
        config=Path(directory)/'captcha.json'
        config.write_text(json.dumps({'provider':'turnstile','site_key':'fixture-public-site-key','secret':'fixture-private-secret-only','timeout':1}));config.chmod(0o600)
        with env(config),h.server()as(base,var):
            admin,member,guest=[h.Client(base)for _ in range(3)]
            a=h.register(admin,'captcha_admin');h.register(member,'captcha_member');guest.session()
            with sqlite3.connect(Path(var)/'gallery.sqlite')as db:db.execute("UPDATE users SET role='admin' WHERE id=?",(a['id'],))
            admin.session();key=req(member,'POST','/api/keys',{'name':'Synthetic CAPTCHA exemption'},201)['key']
            req(admin,'PATCH','/api/manage/abuse',{'captcha_enabled':True,'captcha_actions':['upload']})
            state=req(guest,'GET','/api/site')['site']['abuse']
            assert state['captcha_configured']and state['provider']=='turnstile'and state['site_key']=='fixture-public-site-key'
            assert 'fixture-private-secret-only'not in json.dumps(req(admin,'GET','/api/manage/abuse'))
            assert member.upload(h.png(),{'title':'Missing CAPTCHA'})[0]==422
            assert member.upload(h.png(),{'captcha_token':'short'})[0]==422
            assert guest.upload(h.png(),{'title':'Authorized key exemption'},headers={'Authorization':'Bearer '+key})[0]==201
            req(admin,'PATCH','/api/manage/abuse',{'captcha_bearer_exempt':False})
            assert guest.upload(h.png(),{'title':'Key now needs proof'},headers={'Authorization':'Bearer '+key})[0]==422
            req(admin,'PATCH','/api/manage/abuse',{'captcha_actions':['register','login','upload']})
            req(guest,'POST','/api/auth/register',{'username':'captcha_blocked','email':'safe@example.test','password':'Permitted-password#123'},422)
            req(guest,'POST','/api/auth/login',{'username':'captcha_member','password':'Example-test-password#42'},422)
            req(guest,'POST','/api/auth/password-forgot',{'email':'safe@example.test'},503)
            _,_,headers=guest.request('GET','/api/site')
            csp=headers.get('Content-Security-Policy','')
            assert 'https://challenges.cloudflare.com'in csp and "unsafe-inline"not in csp and "unsafe-eval"not in csp
            req(admin,'PATCH','/api/manage/abuse',{'captcha_enabled':False})
            assert member.upload(h.png(),{'title':'Captcha disabled again'})[0]==201
            _,_,headers=guest.request('GET','/api/site')
            assert 'challenges.cloudflare.com'not in headers.get('Content-Security-Policy','')
    GROUPS.append('Configured CAPTCHA gates selected browser actions before work, preserves explicit valid-key exemption, leaves recovery reachable, and scopes CSP to the active fixed provider; no verify calls are made')

if __name__=='__main__':
    report={'format':'pro-abuse-http-v1','ok':False,'contains_private_data':False,'real_captcha_requests':0,'real_credentials_read':False,'production_changed':False}
    try:main();report.update(ok=True,group_count=len(GROUPS),groups=GROUPS)
    finally:
        OUT.mkdir(parents=True,exist_ok=True);(OUT/'abuse-http-report.json').write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps(report))
