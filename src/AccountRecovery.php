<?php
declare(strict_types=1);
namespace Gallery;

use PDOException;

/** Browser-only account recovery and identity changes; tokens are single-use and version-bound. */
final class AccountRecovery
{
    public function __construct(private readonly App $app) {}

    public static function confirmationRequired(App $app): bool
    {
        return (bool)($app->config['require_email_confirmation']??false);
    }

    public function handle(string $method, string $path): bool
    {
        $public = ['/api/auth/password-forgot','/api/auth/password-reset','/api/auth/email-confirm','/api/auth/email-resend'];
        $identity = ['/api/account/username','/api/account/email'];
        if ($path==='/api/auth/mail-status') {
            $this->app->requireFeature('accounts');
            if ($method!=='GET') throw new HttpError(405,'邮件状态仅支持GET请求');
            $this->app->json(['configured'=>!empty($this->app->config['mail']),'registration_confirmation'=>self::confirmationRequired($this->app)]);
        }
        if (!in_array($path,[...$public,...$identity],true)) return false;
        $this->app->requireFeature('accounts');
        if ($this->app->apiAuthenticated) throw new HttpError(400,'账号验证需要浏览器会话，请勿附带API密钥');
        $cancel = $path==='/api/account/email'&&$method==='DELETE';
        if ($method!=='POST'&&!$cancel) throw new HttpError(405,'账号验证需要POST请求');
        $this->app->authorizeMutation(in_array($path,$public,true));
        if (in_array($path,$identity,true)) AuthSession::browser($this->app);
        match ($path) {
            '/api/auth/password-forgot' => $this->requestPublic('password-reset'),
            '/api/auth/email-resend' => $this->requestPublic('email-verify'),
            '/api/auth/password-reset' => $this->resetPassword(),
            '/api/auth/email-confirm' => $this->confirmEmail(),
            '/api/account/username' => $this->changeUsername(),
            '/api/account/email' => $cancel ? $this->cancelEmail() : $this->requestEmailChange(),
        };
    }

    public function queueRegistration(array $row): void
    {
        $this->issue($row,'email-verify',$row['email']);
    }

    public function requireConfigured(): void
    {
        if (empty($this->app->config['mail'])) throw new HttpError(503,'邮件服务尚未配置，请联系管理员');
    }

    public function profile(string $id): array
    {
        $query=$this->app->db->prepare('SELECT username,email,display_name,bio,website,portfolio_layout,social_links_json,created_at,email_verified FROM users WHERE id=?');$query->execute([$id]);$row=$query->fetch();
        if (!$row) throw new HttpError(401,'请重新登录');
        $row['email_verified']=(bool)$row['email_verified'];
        $row['portfolio_layout']=\Gallery\Modules\ProfileModule::normalizeLayout($row['portfolio_layout']??'justified');
        $row['social_links']=\Gallery\Modules\ProfileModule::decodeSocialLinks($row['social_links_json']??'[]');
        unset($row['social_links_json']);
        $query=$this->app->db->prepare("SELECT t.email FROM account_tokens t JOIN users u ON u.id=t.user_id WHERE t.user_id=? AND t.purpose='email-change' AND t.expires_at>? AND t.session_version=u.session_version AND t.original_email=u.email ORDER BY t.created_at DESC LIMIT 1");$query->execute([$id,$this->app->now()]);$row['pending_email']=$query->fetchColumn()?:null;
        return $row+(new ProfileMedia($this->app))->urls($this->app->user);
    }

    private function requestPublic(string $purpose): never
    {
        $this->requireConfigured();
        $email=$this->email($this->app->input()['email']??null);
        AuthSession::rateLimit($this->app,'mail-request-ip',$this->ip(),20,3600);
        AuthSession::rateLimit($this->app,'mail-request-email',strtolower($email),5,3600);
        $query=$this->app->db->prepare('SELECT * FROM users WHERE email=?');$query->execute([$email]);$row=$query->fetch();$query->closeCursor();
        if ($row&&$row['status']==='active'&&($purpose==='password-reset'?(bool)$row['password_enabled']:!(bool)$row['email_verified'])) {
            $this->issue($row,$purpose,$email);
        }
        // SMTP is handled out-of-band for identical response semantics and no
        // provider latency distinction between existing and unknown accounts.
        $this->app->json(['ok'=>true,'message'=>'如果该邮箱对应可用账号，稍后会收到操作邮件，请同时检查垃圾邮件。']);
    }

    private function resetPassword(): never
    {
        AuthSession::rateLimit($this->app,'mail-reset-ip',$this->ip(),30,900);
        $input=$this->app->input();$token=$this->token($input['token']??null);$password=$input['password']??null;
        if (!is_string($password)||!mb_check_encoding($password,'UTF-8')||mb_strlen($password,'UTF-8')<12||strlen($password)>1024) throw new HttpError(422,'新密码至少12个字符，且不超过1024字节');
        $algorithm=defined('PASSWORD_ARGON2ID')?PASSWORD_ARGON2ID:PASSWORD_DEFAULT;
        if ($algorithm===PASSWORD_BCRYPT&&strlen($password)>72) throw new HttpError(422,'当前密码算法仅支持不超过72字节');
        $hash=password_hash($password,$algorithm);
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $row=$this->validToken($token,'password-reset');
            if (!(bool)$row['password_enabled']) throw new HttpError(422,'链接无效或已过期，请重新申请');
            $update=$this->app->db->prepare('UPDATE users SET password_hash=?,password_enabled=1,session_version=session_version+1 WHERE id=? AND session_version=? AND email=? AND status=\'active\'');$update->execute([$hash,$row['user_id'],$row['session_version'],$row['original_email']]);
            if ($update->rowCount()!==1) throw new HttpError(422,'链接无效或已过期，请重新申请');
            $this->invalidate($row['user_id']);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) { $this->rollback();throw $error; }
        // Recovery proves email ownership, not the second factor: never create
        // an authenticated session or remove the authenticator/recovery codes.
        $this->clearOwnSession($row['user_id']);
        $this->app->json(['ok'=>true,'next'=>'/login','csrf'=>$_SESSION['csrf'],'user'=>AuthSession::publicUser($this->app->user)]);
    }

    private function confirmEmail(): never
    {
        AuthSession::rateLimit($this->app,'mail-confirm-ip',$this->ip(),30,900);
        $token=$this->token($this->app->input()['token']??null);
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $row=$this->validToken($token,null);
            if ($row['purpose']==='email-verify') {
                if ((bool)$row['email_verified']||$row['email']!==$row['original_email']) throw new HttpError(422,'链接无效或已过期，请重新申请');
                $query=$this->app->db->prepare('UPDATE users SET email_verified=1 WHERE id=? AND email=? AND session_version=? AND status=\'active\'');$query->execute([$row['user_id'],$row['email'],$row['session_version']]);
                $query=$this->app->db->prepare("DELETE FROM account_tokens WHERE user_id=? AND purpose='email-verify'");$query->execute([$row['user_id']]);
            } elseif ($row['purpose']==='email-change') {
                $query=$this->app->db->prepare('UPDATE users SET email=?,email_verified=1,session_version=session_version+1 WHERE id=? AND email=? AND session_version=? AND status=\'active\'');$query->execute([$row['email'],$row['user_id'],$row['original_email'],$row['session_version']]);
                if ($query->rowCount()!==1) throw new HttpError(422,'链接无效或已过期，请重新申请');
                $this->invalidate($row['user_id']);
            } else throw new HttpError(422,'链接无效或已过期，请重新申请');
            $this->app->db->exec('COMMIT');
        } catch (PDOException $error) { $this->rollback();if (($error->errorInfo[1]??null)===19) throw new HttpError(409,'该邮箱已被使用，请重新选择');throw $error;
        } catch (\Throwable $error) {$this->rollback();throw $error;}
        if ($row['purpose']==='email-change') $this->clearOwnSession($row['user_id']);
        $this->app->json(['ok'=>true,'purpose'=>$row['purpose'],'next'=>'/login','csrf'=>$_SESSION['csrf'],'user'=>AuthSession::publicUser($this->app->user)]);
    }

    private function requestEmailChange(): never
    {
        $this->requireConfigured();$input=$this->app->input();$email=$this->email($input['email']??null);$user=$this->reauthenticate($input);
        if (strcasecmp($email,$user['email'])===0) throw new HttpError(422,'新邮箱与当前邮箱相同');
        $query=$this->app->db->prepare('SELECT 1 FROM users WHERE email=?');$query->execute([$email]);if ($query->fetchColumn()) throw new HttpError(409,'该邮箱已被使用');
        AuthSession::rateLimit($this->app,'mail-change-user',$user['id'],5,3600);
        $this->issue($user,'email-change',$email);
        $this->app->json(['ok'=>true,'pending_email'=>$email]);
    }

    private function cancelEmail(): never
    {
        $id=$this->app->requireUser()['id'];
        $query=$this->app->db->prepare("DELETE FROM account_tokens WHERE user_id=? AND purpose='email-change'");$query->execute([$id]);
        $this->app->json(['ok'=>true,'pending_email'=>null]);
    }

    private function changeUsername(): never
    {
        $input=$this->app->input();$name=$input['username']??null;
        if (!is_string($name)||!preg_match('/^[A-Za-z0-9_-]{3,32}$/D',$name)) throw new HttpError(422,'用户名需为3–32位字母、数字、下划线或短横线');
        $user=$this->reauthenticate($input);
        AuthSession::rateLimit($this->app,'rename-user',$user['id'],5,3600);
        if ($name===$user['username']) $this->app->json(['user'=>AuthSession::publicUser($this->app->user),'profile'=>$this->profile($user['id']),'csrf'=>$_SESSION['csrf']]);
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $query=$this->app->db->prepare('SELECT user_id FROM username_aliases WHERE username=?');$query->execute([$name]);$reserved=$query->fetchColumn();
            if ($reserved!==false&&$reserved!==$user['id']) throw new HttpError(409,'该用户名已被使用或保留');
            $query=$this->app->db->prepare('UPDATE users SET username=? WHERE id=? AND username=? AND session_version=?');$query->execute([$name,$user['id'],$user['username'],$user['session_version']]);
            if ($query->rowCount()!==1) throw new HttpError(409,'账号已变化，请重新登录');
            $query=$this->app->db->prepare('DELETE FROM username_aliases WHERE username=? AND user_id=?');$query->execute([$name,$user['id']]);
            // Case-only changes already resolve through users' NOCASE index.
            if (strcasecmp($name,$user['username'])!==0) {
                $query=$this->app->db->prepare('INSERT INTO username_aliases(username,user_id,created_at) VALUES(?,?,?) ON CONFLICT(username) DO UPDATE SET user_id=excluded.user_id');$query->execute([$user['username'],$user['id'],$this->app->now()]);
            }
            $this->app->db->exec('COMMIT');
        } catch (PDOException $error) {$this->rollback();if (($error->errorInfo[1]??null)===19) throw new HttpError(409,'该用户名已被使用或保留');throw $error;
        } catch (\Throwable $error) {$this->rollback();throw $error;}
        $user['username']=$name;AuthSession::establish($this->app,$user,(int)$user['session_version']);
        $this->app->json(['user'=>AuthSession::publicUser($user),'profile'=>$this->profile($user['id']),'csrf'=>$_SESSION['csrf']]);
    }

    private function reauthenticate(array $input): array
    {
        $id=AuthSession::browser($this->app)['id'];
        AuthSession::rateLimit($this->app,'identity-reauth',$id."\0".$this->ip(),10,900);
        $query=$this->app->db->prepare('SELECT * FROM users WHERE id=?');$query->execute([$id]);$row=$query->fetch();
        if (!$row||$row['status']!=='active'||(int)($_SESSION['session_version']??-1)!==(int)$row['session_version']) throw new HttpError(401,'请重新登录');
        $password=$input['current_password']??'';
        $recent=($_SESSION['github_reauthenticated_user']??null)===$id&&(int)($_SESSION['github_reauthenticated_at']??0)>=time()-600;
        $valid=(bool)$row['password_enabled']&&is_string($password)&&strlen($password)<=1024&&password_verify($password,$row['password_hash']);
        if (!$valid&&!$recent) throw new HttpError(401,'请验证当前密码或重新验证GitHub身份');
        return $row;
    }

    private function issue(array $user,string $purpose,string $email): void
    {
        $token=bin2hex(random_bytes(32));$hash=hash('sha256',$token);$now=$this->app->now();$expiry=gmdate('Y-m-d\TH:i:s\Z',time()+($purpose==='password-reset'?1800:86400));
        $path=$purpose==='password-reset'?'/account/password-reset':'/account/email-confirm';
        // Tokens live in the fragment so access/proxy logs and Referer headers
        // never receive them; only the explicit browser POST consumes a token.
        $url=$this->app->baseUrl().$path.'#token='.$token;
        $subject=$purpose==='password-reset'?'重置本站密码':($purpose==='email-change'?'确认新的登录邮箱':'确认本站注册邮箱');
        $body=$subject."\n\n请打开以下链接并确认操作：\n".$url."\n\n链接有效期".($purpose==='password-reset'?'30分钟':'24小时')."。若不是你本人申请，请忽略本邮件。\n";
        $own=!$this->app->db->inTransaction();
        if ($own) $this->app->db->beginTransaction();
        try {
            $query=$this->app->db->prepare('DELETE FROM account_tokens WHERE user_id=? AND purpose=?');$query->execute([$user['id'],$purpose]);
            $query=$this->app->db->prepare('INSERT INTO account_tokens(token_hash,user_id,purpose,email,original_email,session_version,created_at,expires_at) SELECT ?,id,?, ?,email,session_version,?,? FROM users WHERE id=? AND status=\'active\' AND session_version=?');$query->execute([$hash,$purpose,$email,$now,$expiry,$user['id'],$user['session_version']??0]);
            if ($query->rowCount()!==1) throw new HttpError(409,'账号已变化，请重新申请');
            (new MailQueue($this->app->db,$this->app->config))->enqueue($hash,$email,$subject,$body);
            if ($own) $this->app->db->commit();
        } catch (\Throwable $error) {if ($own&&$this->app->db->inTransaction()) $this->app->db->rollBack();throw $error;}
    }

    private function validToken(string $token,?string $purpose): array
    {
        $query=$this->app->db->prepare('SELECT t.*,u.status,u.email AS current_email,u.session_version AS current_version,u.password_enabled,u.email_verified FROM account_tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=?');$query->execute([hash('sha256',$token)]);$row=$query->fetch();$query->closeCursor();
        if (!$row||($purpose!==null&&$row['purpose']!==$purpose)||$row['expires_at']<=$this->app->now()||$row['status']!=='active'||(int)$row['session_version']!==(int)$row['current_version']||$row['current_email']!==$row['original_email']) throw new HttpError(422,'链接无效或已过期，请重新申请');
        return $row;
    }

    public function invalidate(string $id): void
    {
        foreach (['api_keys','account_tokens'] as $table) {
            $query=$this->app->db->prepare('DELETE FROM '.$table.' WHERE user_id=?');$query->execute([$id]);
        }
        UserSessions::revokeAllForUser($this->app->db, $id, $this->app->now());
    }

    private function clearOwnSession(string $id): void
    {
        if (($this->app->user['id']??null)===$id||($_SESSION['pending_2fa']['user_id']??null)===$id) {
            $_SESSION=[];if (!session_regenerate_id(true)) throw new \RuntimeException('Unable to rotate account session.');$_SESSION['csrf']=bin2hex(random_bytes(32));$this->app->user=null;
        }
    }

    private function email(mixed $value): string
    {
        if (!is_string($value)||strlen($value)>254||filter_var($value,FILTER_VALIDATE_EMAIL)===false||preg_match('/[\x00-\x20\x7f]/',$value)) throw new HttpError(422,'请填写有效的邮箱地址');
        return strtolower($value);
    }

    private function token(mixed $value): string
    {
        if (!is_string($value)||!preg_match('/^[a-f0-9]{64}$/D',$value)) throw new HttpError(422,'链接无效或已过期，请重新申请');
        return $value;
    }

    private function ip(): string {return $this->app->clientAddress();}
    private function rollback(): void {try {$this->app->db->exec('ROLLBACK');}catch (\Throwable) {}}
}
