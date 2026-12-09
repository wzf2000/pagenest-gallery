<?php
declare(strict_types=1);
namespace Gallery;

use PDO;

/** Encrypted, bounded at-least-once SMTP outbox; public requests never contact SMTP. */
final class MailQueue
{
    public function __construct(private readonly PDO $db, private readonly array $config) {}

    public function enqueue(string $tokenHash, string $to, string $subject, string $body): void
    {
        $json = json_encode(['to'=>$to,'subject'=>$subject,'body'=>$body], JSON_UNESCAPED_UNICODE|JSON_THROW_ON_ERROR);
        $iv = random_bytes(12); $tag = '';
        $encrypted = openssl_encrypt($json, 'aes-256-gcm', $this->key(), OPENSSL_RAW_DATA, $iv, $tag, 'gallery-account-mail-v1', 16);
        if (!is_string($encrypted)) throw new \RuntimeException('Unable to protect queued mail.');
        $now = gmdate('Y-m-d\TH:i:s\Z');
        $query = $this->db->prepare('INSERT INTO account_mail_outbox(id,token_hash,ciphertext,next_attempt_at,created_at) VALUES(?,?,?,?,?)');
        $query->execute([bin2hex(random_bytes(10)), $tokenHash, 'v1:'.base64_encode($iv.$tag.$encrypted), $now, $now]);
    }

    public function pending(): int
    {
        return (int)$this->db->query('SELECT COUNT(*) FROM account_mail_outbox')->fetchColumn();
    }

    public function deliver(int $limit = 20): array
    {
        if ($limit < 1 || $limit > 100) throw new \InvalidArgumentException('Invalid delivery batch limit.');
        if (empty($this->config['mail'])) return ['ok'=>false,'configured'=>false,'sent'=>0,'failed'=>0,'pending'=>$this->pending()];
        $file = $this->config['var_dir'].'/mail-delivery.lock';
        if (is_link($file)) throw new \RuntimeException('Invalid mail delivery lock.');
        $lock = fopen($file, 'c');
        if ($lock === false) throw new \RuntimeException('Unable to open mail delivery lock.');
        chmod($file, 0600);
        try {
            if (!flock($lock, LOCK_EX|LOCK_NB)) return ['ok'=>true,'busy'=>true,'sent'=>0,'failed'=>0,'pending'=>$this->pending()];
            $sent = 0; $failed = 0; $now = gmdate('Y-m-d\TH:i:s\Z');
            $delete = $this->db->prepare("DELETE FROM account_tokens WHERE expires_at<=? OR NOT EXISTS(SELECT 1 FROM users u WHERE u.id=account_tokens.user_id AND u.session_version=account_tokens.session_version AND u.email=account_tokens.original_email AND u.status='active')"); $delete->execute([$now]);
            $query = $this->db->prepare('SELECT o.id,o.token_hash,o.ciphertext,o.attempts FROM account_mail_outbox o JOIN account_tokens t ON t.token_hash=o.token_hash JOIN users u ON u.id=t.user_id WHERE o.next_attempt_at<=? AND o.attempts<5 AND t.expires_at>? AND t.session_version=u.session_version AND u.status=\'active\' ORDER BY o.created_at,o.id LIMIT ?');
            $query->bindValue(1,$now);$query->bindValue(2,$now);$query->bindValue(3,$limit,PDO::PARAM_INT);$query->execute();
            $items = $query->fetchAll(); $query->closeCursor();
            $transport = new MailTransport($this->config['mail']);
            foreach ($items as $item) {
                try {
                    $message = $this->decrypt($item['ciphertext']);
                    $transport->send($message['to'], $message['subject'], $message['body']);
                    $done = $this->db->prepare('DELETE FROM account_mail_outbox WHERE id=?');$done->execute([$item['id']]); ++$sent;
                } catch (\Throwable) {
                    $attempts = (int)$item['attempts']+1;
                    $next = gmdate('Y-m-d\TH:i:s\Z',time()+min(3600,60*(2**$attempts)));
                    $update = $this->db->prepare('UPDATE account_mail_outbox SET attempts=?,next_attempt_at=? WHERE id=?');$update->execute([$attempts,$next,$item['id']]); ++$failed;
                }
            }
            return ['ok'=>$failed===0,'configured'=>true,'sent'=>$sent,'failed'=>$failed,'pending'=>$this->pending()];
        } finally {flock($lock,LOCK_UN);fclose($lock);}
    }

    private function key(): string
    {
        $key = $this->config['secret_key']??null;
        if (!is_string($key)||strlen($key)!==32) throw new \RuntimeException('Queued mail requires the preserved application key.');
        return $key;
    }

    private function decrypt(string $cipher): array
    {
        $raw = str_starts_with($cipher,'v1:') ? base64_decode(substr($cipher,3),true) : false;
        if (!is_string($raw)||strlen($raw)<29||strlen($raw)>65536) throw new \RuntimeException('Invalid queued mail.');
        $json = openssl_decrypt(substr($raw,28),'aes-256-gcm',$this->key(),OPENSSL_RAW_DATA,substr($raw,0,12),substr($raw,12,16),'gallery-account-mail-v1');
        if (!is_string($json)) throw new \RuntimeException('Unable to open queued mail.');
        $data = json_decode($json,true,8,JSON_THROW_ON_ERROR);
        if (!is_array($data)||!is_string($data['to']??null)||!is_string($data['subject']??null)||!is_string($data['body']??null)) throw new \RuntimeException('Invalid queued mail.');
        return $data;
    }
}
