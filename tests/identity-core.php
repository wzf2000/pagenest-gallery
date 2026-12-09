<?php
declare(strict_types=1);
require dirname(__DIR__) . '/src/bootstrap.php';
use Gallery\AuthSession;
use Gallery\GitHubClient;
use Gallery\HttpError;
function check(bool $condition, string $message): void { if (!$condition) throw new RuntimeException($message); }
$urls=[];
$client=new GitHubClient(['client_id'=>'client','client_secret'=>'secret'],static function(string $url,?array $form,?string $token) use (&$urls): array {
 $urls[]=$url;
 if (str_contains($url,'access_token')) { check($form['code_verifier']==='verifier','PKCE verifier passed to exchange');return ['access_token'=>'fixture-token']; }
 if (str_ends_with($url,'/emails')) return [['email'=>'secondary@example.test','verified'=>true,'primary'=>false],['email'=>'PRIMARY@example.test','verified'=>true,'primary'=>true],['email'=>'unverified@example.test','verified'=>false,'primary'=>true]];
 return ['id'=>123,'login'=>'octocat','name'=>'Example'];
});
$identity=$client->identity('code','verifier','https://example.test/auth/github/callback');
check($identity===['id'=>'123','login'=>'octocat','email'=>'primary@example.test','display_name'=>'Example'],'Only provider ID and verified primary email are trusted');
check($urls===['https://github.com/login/oauth/access_token','https://api.github.com/user','https://api.github.com/user/emails'],'Provider requests use fixed hosts');
foreach (['//evil.example','https://evil.example','/%2Fevil.example','/a%0d%0aLocation:evil','/\\evil','/api/session','/auth/github/callback','/account/two-factor'] as $path) check(AuthSession::safeNext($path)==='/','Reject unsafe/auth return path');
check(AuthSession::safeNext('/user/octocat?sort=recent')==='/user/octocat?sort=recent','Keep safe local return path');
foreach (['token','identity','email'] as $failure) {
 $bad=new GitHubClient(['client_id'=>'client','client_secret'=>'secret'],static function(string $url,?array $form,?string $token) use ($failure): array {
  if(str_contains($url,'access_token')) return ['access_token'=>$failure==='token'?"bad\r\nToken":'fixture-token'];
  if(str_ends_with($url,'/emails')) return [['email'=>'unverified@example.test','verified'=>false,'primary'=>true]];
  return ['id'=>$failure==='identity'?'../outside':123,'login'=>'octocat'];
 });
 try {$bad->identity('code','verifier','https://example.test/auth/github/callback');throw new RuntimeException('Invalid provider data accepted');}
 catch(HttpError $error){check($error->status===($failure==='email'?422:502),'Provider failure is explicit');}
}
echo "PASS: fixed-host provider identity validation and safe return paths\n";
