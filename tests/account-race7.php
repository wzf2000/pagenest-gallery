<?php
declare(strict_types=1);
/** Deterministic interleavings: resume an already-authorized request after revocation. */
require dirname(__DIR__).'/src/bootstrap.php';
if (PHP_SAPI!=='cli'||!in_array($argv[1]??'',['changePassword','setPassword','createKey','bearerKey','staleLogin','staleEstablish','staleTwoFactor','staleChallenge','freshLogin','freshTwoFactor'],true)) exit(2);
$mode=$argv[1];
try {
    $app=new Gallery\App(); $id=str_repeat('a',20);$password='Account-mail-fixture-pass#42';
    $hash=password_hash($password,PASSWORD_DEFAULT);
    $app->db->prepare('INSERT INTO users(id,username,email,password_hash,created_at,password_enabled)VALUES(?,?,?,?,?,?)')->execute([$id,'race_user','race@example.test',$hash,$app->now(),$mode==='setPassword'?0:1]);
    $row=$app->db->query('SELECT * FROM users')->fetch();
    if (in_array($mode,['staleLogin','staleEstablish','staleTwoFactor','staleChallenge','freshLogin','freshTwoFactor'],true)) {
        $_SESSION=['csrf'=>bin2hex(random_bytes(32))];$app->user=null;
        if (in_array($mode,['staleTwoFactor','staleChallenge','freshTwoFactor'],true)) {
            $secret='JBSWY3DPEHPK3PXP';
            $app->db->prepare('INSERT INTO user_two_factors(user_id,secret_cipher,created_at)VALUES(?,?,?)')->execute([$id,Gallery\Totp::encrypt($secret,$app->config['secret_key']),$app->now()]);
        }
        if ($mode==='staleChallenge') {
            $result=Gallery\AuthSession::beginLogin($app,$row,0,'/mine');
            if (!($result['two_factor_required']??false)) throw new RuntimeException();
        }
        if (str_starts_with($mode,'stale')) $app->db->exec('UPDATE users SET session_version=1');
        if ($mode==='staleEstablish') {Gallery\AuthSession::establish($app,$row,0);throw new RuntimeException();}
        if ($mode==='staleChallenge') {
            $_POST=['code'=>Gallery\Totp::code($secret,intdiv(time(),30))];
            (new ReflectionMethod(Gallery\Modules\TwoFactorModule::class,'completeLogin'))->invoke(new Gallery\Modules\TwoFactorModule($app));throw new RuntimeException();
        }
        $result=Gallery\AuthSession::beginLogin($app,$row,0,'/mine');
        if (str_starts_with($mode,'stale')) throw new RuntimeException();
        if ($mode==='freshLogin') {
            if (($result['user']['id']??null)!==$id||(int)($_SESSION['session_version']??-1)!==0||isset($_SESSION['pending_2fa'])) throw new RuntimeException();
            echo 'allowed';exit(0);
        }
        if (!($result['two_factor_required']??false)||$app->user!==null) throw new RuntimeException();
        $_POST=['code'=>Gallery\Totp::code($secret,intdiv(time(),30))];
        (new ReflectionMethod(Gallery\Modules\TwoFactorModule::class,'completeLogin'))->invoke(new Gallery\Modules\TwoFactorModule($app));throw new RuntimeException();
    }
    $app->user=Gallery\AuthSession::publicUser($row);$_SESSION['user_id']=$id;$_SESSION['session_version']=0;
    $_SESSION['github_reauthenticated_user']=$id;$_SESSION['github_reauthenticated_at']=time();
    if ($mode==='bearerKey') {
        $token='gw_'.str_repeat('A',40);$app->db->prepare('INSERT INTO api_keys(id,user_id,token_hash,name,created_at)VALUES(?,?,?,?,?)')->execute([str_repeat('b',20),$id,hash('sha256',$token),'original',$app->now()]);
        $app->apiAuthenticated=true;$_SERVER['HTTP_AUTHORIZATION']='Bearer '.$token;
    }
    // Reset/email confirmation committed while this request was paused after
    // App/session or Bearer authentication: both old sessions and keys revoke.
    $app->db->exec('UPDATE users SET session_version=1');$app->db->exec('DELETE FROM api_keys');
    $_POST=['current_password'=>$password,'password'=>'Race-new-password-fixture#42','name'=>'stale-request-key'];
    $method=$mode==='bearerKey'?'createKey':$mode;$reflection=new ReflectionMethod(Gallery\Modules\AuthModule::class,$method);
    $reflection->invoke(new Gallery\Modules\AuthModule($app),...($method==='createKey'?[$id]:[]));
    throw new RuntimeException('Old request unexpectedly returned.');
} catch (Gallery\HttpError $error) {
    $expected=in_array($mode,['staleLogin','staleEstablish','staleTwoFactor'],true)?403:401;
    if ($error->status!==$expected) {echo 'unexpected-status';exit(1);}
    if (str_starts_with($mode,'stale')&&(isset($_SESSION['user_id'])||isset($_SESSION['pending_2fa']))) {echo 'session-revived';exit(1);}
    $after=$app->db->query('SELECT password_hash,session_version,password_enabled FROM users')->fetch();
    if ($after['password_hash']!==$hash||(int)$after['session_version']!==1||(int)$app->db->query('SELECT COUNT(*) FROM api_keys')->fetchColumn()!==0) {echo 'state-changed';exit(1);}
    echo 'blocked';exit(0);
} catch (Throwable) {echo 'rehearsal-failed';exit(2);}
