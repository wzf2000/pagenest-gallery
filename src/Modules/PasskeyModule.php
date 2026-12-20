<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AuditLog;
use Gallery\AuthSession;
use Gallery\HttpError;
use Gallery\WebAuthn;
use Gallery\Webhooks;
use PDO;
use PDOException;

/** Passkeys / WebAuthn registration, management, and passwordless sign-in (schema 12, zero DDL). */
final class PasskeyModule
{
    private const MAX_PASSKEYS_PER_USER = 10;
    private const CHALLENGE_TTL_SECONDS = 300;
    private const ALLOWED_TRANSPORTS = ['usb', 'nfc', 'ble', 'hybrid', 'internal', 'smart-card'];

    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        $isAccount = $path === '/api/account/passkeys'
            || $path === '/api/account/passkeys/register/options'
            || $path === '/api/account/passkeys/register/verify'
            || preg_match('#^/api/account/passkeys/([a-f0-9]{20})$#D', $path, $itemMatch) === 1;
        $isAuth = $path === '/api/auth/passkey/options' || $path === '/api/auth/passkey/verify';

        if (!$isAccount && !$isAuth) {
            return false;
        }

        $this->app->requireFeature('accounts');
        $this->app->requireFeature('passkeys');
        if ($this->app->apiAuthenticated) {
            throw new HttpError(400, '通行密钥操作需要浏览器会话，请勿附带 API 密钥');
        }

        if ($isAuth) {
            if ($method !== 'POST') {
                throw new HttpError(405, '通行密钥登录接口需要 POST 请求');
            }
            $this->app->authorizeMutation(true);
            if ($path === '/api/auth/passkey/options') {
                $this->loginOptions();
            }
            $this->loginVerify();
        }

        $user = AuthSession::browser($this->app);
        if ($path === '/api/account/passkeys') {
            if ($method !== 'GET') {
                throw new HttpError(405, '通行密钥列表仅支持 GET 请求');
            }
            $this->listPasskeys($user);
        }
        if ($path === '/api/account/passkeys/register/options') {
            if ($method !== 'POST') {
                throw new HttpError(405, '获取注册选项需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $this->registerOptions($user);
        }
        if ($path === '/api/account/passkeys/register/verify') {
            if ($method !== 'POST') {
                throw new HttpError(405, '校验通行密钥注册需要 POST 请求');
            }
            $this->app->authorizeMutation();
            $this->registerVerify($user);
        }
        if (isset($itemMatch[1])) {
            $id = $itemMatch[1];
            if ($method === 'PATCH') {
                $this->app->authorizeMutation();
                $this->renamePasskey($user, $id);
            }
            if ($method === 'DELETE') {
                $this->app->authorizeMutation();
                $this->deletePasskey($user, $id);
            }
            throw new HttpError(405, '该通行密钥接口不支持此请求方法');
        }

        return false;
    }

    private function listPasskeys(array $user): never
    {
        $stmt = $this->app->db->prepare(
            'SELECT id, name, alg, transports_json, last_used_at, created_at FROM user_passkeys WHERE user_id = ? ORDER BY created_at DESC, id DESC'
        );
        $stmt->execute([$user['id']]);
        $items = [];
        foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $items[] = $this->view($row);
        }
        $this->app->json(['items' => $items]);
    }

    private function registerOptions(array $user): never
    {
        $countStmt = $this->app->db->prepare('SELECT COUNT(*) FROM user_passkeys WHERE user_id = ?');
        $countStmt->execute([$user['id']]);
        if ((int) $countStmt->fetchColumn() >= self::MAX_PASSKEYS_PER_USER) {
            throw new HttpError(422, '每个账号最多可绑定 10 个通行密钥，请先移除不再使用的设备');
        }

        $existingStmt = $this->app->db->prepare('SELECT credential_id_b64, transports_json FROM user_passkeys WHERE user_id = ?');
        $existingStmt->execute([$user['id']]);
        $exclude = [];
        foreach ($existingStmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $entry = ['type' => 'public-key', 'id' => (string) $row['credential_id_b64']];
            $transports = $this->decodeTransports((string) ($row['transports_json'] ?? '[]'));
            if ($transports !== []) {
                $entry['transports'] = $transports;
            }
            $exclude[] = $entry;
        }

        $origin = WebAuthn::expectedOrigin($this->app);
        $rpId = WebAuthn::rpIdFromOrigin($origin);
        $challenge = WebAuthn::base64UrlEncode(random_bytes(32));
        $siteName = mb_substr((string) ($this->app->config['site']['name'] ?? 'PageNest Gallery'), 0, 80, 'UTF-8');
        $displayName = trim((string) ($user['display_name'] ?? ''));
        if ($displayName === '') {
            $displayName = (string) $user['username'];
        }

        $_SESSION['webauthn_reg'] = [
            'user_id' => (string) $user['id'],
            'session_version' => (int) ($_SESSION['session_version'] ?? 0),
            'challenge' => $challenge,
            'origin' => $origin,
            'rp_id' => $rpId,
            'expires_at' => time() + self::CHALLENGE_TTL_SECONDS,
        ];

        $this->app->json([
            'rp' => [
                'name' => $siteName,
                'id' => $rpId,
            ],
            'user' => [
                'id' => WebAuthn::base64UrlEncode((string) $user['id']),
                'name' => (string) $user['username'],
                'displayName' => $displayName,
            ],
            'challenge' => $challenge,
            'pubKeyCredParams' => [
                ['type' => 'public-key', 'alg' => WebAuthn::ALG_ES256],
                ['type' => 'public-key', 'alg' => WebAuthn::ALG_RS256],
            ],
            'timeout' => 60000,
            'excludeCredentials' => $exclude,
            'authenticatorSelection' => [
                'residentKey' => 'preferred',
                'userVerification' => 'preferred',
            ],
            'attestation' => 'none',
        ]);
    }

    private function registerVerify(array $user): never
    {
        // Consume challenge immediately so replays fail even when verification errors out.
        $pending = $_SESSION['webauthn_reg'] ?? null;
        unset($_SESSION['webauthn_reg']);

        if (!is_array($pending)
            || ($pending['expires_at'] ?? 0) < time()
            || ($pending['user_id'] ?? null) !== $user['id']
            || (int) ($pending['session_version'] ?? -1) !== (int) ($_SESSION['session_version'] ?? 0)
            || !is_string($pending['challenge'] ?? null)
            || !is_string($pending['origin'] ?? null)
            || !is_string($pending['rp_id'] ?? null)) {
            throw new HttpError(403, '通行密钥注册挑战已失效，请重试');
        }

        $input = $this->app->input();
        $credential = is_array($input['credential'] ?? null) ? $input['credential'] : $input;
        $response = is_array($credential['response'] ?? null) ? $credential['response'] : $credential;

        $clientDataJson = $response['clientDataJSON'] ?? null;
        $attestationObject = $response['attestationObject'] ?? null;
        if (!is_string($clientDataJson) || !is_string($attestationObject)) {
            throw new HttpError(422, '缺少通行密钥注册响应数据');
        }
        $name = $this->validateName($input['name'] ?? ($credential['name'] ?? 'Passkey'));
        $rawTransports = $response['transports'] ?? ($credential['transports'] ?? ($input['transports'] ?? []));
        $transports = $this->sanitizeTransports($rawTransports);

        $verified = WebAuthn::verifyRegistration(
            $clientDataJson,
            $attestationObject,
            $pending['challenge'],
            $pending['origin'],
            $pending['rp_id']
        );

        $id = $this->app->id();
        $now = $this->app->now();

        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $countStmt = $this->app->db->prepare('SELECT COUNT(*) FROM user_passkeys WHERE user_id = ?');
            $countStmt->execute([$user['id']]);
            if ((int) $countStmt->fetchColumn() >= self::MAX_PASSKEYS_PER_USER) {
                throw new HttpError(422, '每个账号最多可绑定 10 个通行密钥，请先移除不再使用的设备');
            }

            $stmt = $this->app->db->prepare(
                'INSERT INTO user_passkeys (id, user_id, credential_id_b64, public_key_pem, alg, sign_count, transports_json, name, last_used_at, created_at) '
                . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)'
            );
            $stmt->execute([
                $id,
                $user['id'],
                $verified['credential_id_b64'],
                $verified['public_key_pem'],
                $verified['alg'],
                $verified['sign_count'],
                json_encode($transports, JSON_THROW_ON_ERROR),
                $name,
                $now,
            ]);
            AuditLog::record($this->app, 'auth.passkey_added', 'passkey', $id, [
                'name' => $name,
                'alg' => $verified['alg'],
            ], $user);
            $this->app->db->exec('COMMIT');
        } catch (PDOException $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->exec('ROLLBACK');
            }
            if (($error->errorInfo[1] ?? null) === 19) {
                throw new HttpError(409, '该通行密钥凭证已被注册');
            }
            throw $error;
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->exec('ROLLBACK');
            }
            throw $error;
        }

        Webhooks::dispatch($this->app, 'auth.passkey_added', [
            'passkey_id' => $id,
            'name' => $name,
            'alg' => $verified['alg'],
            'user_id' => $user['id'],
            'username' => $user['username'] ?? '',
            'created_at' => $now,
        ]);

        $this->app->json([
            'passkey' => [
                'id' => $id,
                'name' => $name,
                'alg' => $verified['alg'],
                'transports' => $transports,
                'last_used_at' => null,
                'created_at' => $now,
            ],
        ], 201);
    }

    private function renamePasskey(array $user, string $id): never
    {
        $input = $this->app->input();
        if (!array_key_exists('name', $input) || array_diff(array_keys($input), ['name']) !== []) {
            throw new HttpError(422, '仅支持修改通行密钥名称');
        }
        $name = $this->validateName($input['name']);
        $stmt = $this->app->db->prepare('UPDATE user_passkeys SET name = ? WHERE id = ? AND user_id = ?');
        $stmt->execute([$name, $id, $user['id']]);
        if ($stmt->rowCount() !== 1) {
            throw new HttpError(404, '未找到该通行密钥');
        }
        $rowStmt = $this->app->db->prepare(
            'SELECT id, name, alg, transports_json, last_used_at, created_at FROM user_passkeys WHERE id = ? AND user_id = ?'
        );
        $rowStmt->execute([$id, $user['id']]);
        $row = $rowStmt->fetch(PDO::FETCH_ASSOC);
        if (!$row) {
            throw new HttpError(404, '未找到该通行密钥');
        }
        $this->app->json(['passkey' => $this->view($row)]);
    }

    private function deletePasskey(array $user, string $id): never
    {
        $this->app->db->beginTransaction();
        try {
            $find = $this->app->db->prepare('SELECT id, name FROM user_passkeys WHERE id = ? AND user_id = ? LIMIT 1');
            $find->execute([$id, $user['id']]);
            $row = $find->fetch(PDO::FETCH_ASSOC);
            $find->closeCursor();
            if (!$row) {
                throw new HttpError(404, '未找到该通行密钥');
            }
            $del = $this->app->db->prepare('DELETE FROM user_passkeys WHERE id = ? AND user_id = ?');
            $del->execute([$id, $user['id']]);
            AuditLog::record($this->app, 'auth.passkey_removed', 'passkey', $id, [
                'name' => (string) $row['name'],
            ], $user);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $this->app->json(['ok' => true]);
    }

    private function loginOptions(): never
    {
        AuthSession::rateLimit($this->app, 'passkey-options', $this->app->clientAddress(), 60, 900);
        $input = $this->app->input();
        $usernameRaw = $input['username'] ?? '';
        $allow = [];

        if (is_string($usernameRaw) && trim($usernameRaw) !== '') {
            $username = trim($usernameRaw);
            if (strlen($username) <= 254) {
                $stmt = $this->app->db->prepare(
                    "SELECT p.credential_id_b64, p.transports_json "
                    . "FROM user_passkeys p JOIN users u ON u.id = p.user_id "
                    . "WHERE (u.username = ? OR u.email = ?) AND u.status = 'active' AND u.email_verified = 1"
                );
                $stmt->execute([$username, strtolower($username)]);
                foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
                    $entry = ['type' => 'public-key', 'id' => (string) $row['credential_id_b64']];
                    $transports = $this->decodeTransports((string) ($row['transports_json'] ?? '[]'));
                    if ($transports !== []) {
                        $entry['transports'] = $transports;
                    }
                    $allow[] = $entry;
                }
            }
        }

        $origin = WebAuthn::expectedOrigin($this->app);
        $rpId = WebAuthn::rpIdFromOrigin($origin);
        $challenge = WebAuthn::base64UrlEncode(random_bytes(32));

        $_SESSION['webauthn_login'] = [
            'challenge' => $challenge,
            'origin' => $origin,
            'rp_id' => $rpId,
            'expires_at' => time() + self::CHALLENGE_TTL_SECONDS,
        ];

        $this->app->json([
            'challenge' => $challenge,
            'timeout' => 60000,
            'rpId' => $rpId,
            'userVerification' => 'preferred',
            'allowCredentials' => $allow,
        ]);
    }

    private function loginVerify(): never
    {
        AuthSession::rateLimit($this->app, 'passkey-verify', $this->app->clientAddress(), 30, 900);

        $pending = $_SESSION['webauthn_login'] ?? null;
        unset($_SESSION['webauthn_login']);

        if (!is_array($pending)
            || ($pending['expires_at'] ?? 0) < time()
            || !is_string($pending['challenge'] ?? null)
            || !is_string($pending['origin'] ?? null)
            || !is_string($pending['rp_id'] ?? null)) {
            throw new HttpError(403, '通行密钥登录挑战已失效，请重新尝试');
        }

        $input = $this->app->input();
        $credential = is_array($input['credential'] ?? null) ? $input['credential'] : $input;
        $response = is_array($credential['response'] ?? null) ? $credential['response'] : $credential;

        $credId = $credential['id'] ?? ($credential['rawId'] ?? ($input['credential_id'] ?? null));
        $clientDataJson = $response['clientDataJSON'] ?? null;
        $authenticatorData = $response['authenticatorData'] ?? null;
        $signature = $response['signature'] ?? null;

        if (!is_string($credId) || $credId === '' || strlen($credId) > 2048
            || !is_string($clientDataJson) || !is_string($authenticatorData) || !is_string($signature)) {
            throw new HttpError(422, '通行密钥登录验证参数无效');
        }

        // Normalize base64url credential ID (strip trailing padding if supplied)
        $normalizedCredId = rtrim($credId, '=');
        $stmt = $this->app->db->prepare(
            'SELECT p.id AS passkey_id, p.name AS passkey_name, p.public_key_pem, p.alg, p.sign_count, '
            . 'u.id, u.username, u.display_name, u.created_at, u.session_version, u.role, u.status, u.email_verified, u.avatar_path, u.cover_path '
            . 'FROM user_passkeys p JOIN users u ON u.id = p.user_id '
            . 'WHERE p.credential_id_b64 = ? LIMIT 1'
        );
        $stmt->execute([$normalizedCredId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);
        $stmt->closeCursor();

        if (!$row) {
            throw new HttpError(401, '未找到对应的通行密钥，请使用其他方式登录');
        }
        if (($row['status'] ?? 'active') !== 'active') {
            throw new HttpError(403, '该账号当前不可登录');
        }
        if ((int) ($row['email_verified'] ?? 0) !== 1) {
            throw new HttpError(403, '请先确认注册邮箱，再登录');
        }

        $storedCount = (int) $row['sign_count'];
        $verified = WebAuthn::verifyAssertion(
            $clientDataJson,
            $authenticatorData,
            $signature,
            $pending['challenge'],
            $pending['origin'],
            $pending['rp_id'],
            (string) $row['public_key_pem'],
            $storedCount
        );

        $now = $this->app->now();
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $upd = $this->app->db->prepare(
                'UPDATE user_passkeys SET sign_count = ?, last_used_at = ? WHERE id = ? AND sign_count = ?'
            );
            $upd->execute([$verified['sign_count'], $now, $row['passkey_id'], $storedCount]);
            if ($upd->rowCount() !== 1) {
                throw new HttpError(409, '通行密钥状态已发生变化，请重新尝试登录');
            }
            AuditLog::record($this->app, 'auth.passkey_login', 'passkey', (string) $row['passkey_id'], [
                'name' => (string) $row['passkey_name'],
                'alg' => (int) $row['alg'],
            ], $row);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->exec('ROLLBACK');
            }
            throw $error;
        }

        AuthSession::establish($this->app, $row, (int) $row['session_version']);
        $next = AuthSession::safeNext($input['next'] ?? '/');
        $this->app->json([
            'user' => AuthSession::publicUser($this->app->user),
            'csrf' => $_SESSION['csrf'],
            'next' => $next,
        ]);
    }

    private function validateName(mixed $value): string
    {
        if (!is_string($value)) {
            return 'Passkey';
        }
        $clean = trim(preg_replace('/[\x00-\x1F\x7F]+/', ' ', $value) ?? '');
        if ($clean === '') {
            return 'Passkey';
        }
        if (!mb_check_encoding($clean, 'UTF-8')) {
            throw new HttpError(422, '通行密钥名称编码无效');
        }
        return mb_substr($clean, 0, 64, 'UTF-8');
    }

    private function sanitizeTransports(mixed $raw): array
    {
        if (!is_array($raw)) {
            return [];
        }
        $clean = [];
        foreach ($raw as $item) {
            if (is_string($item) && in_array($item, self::ALLOWED_TRANSPORTS, true) && !in_array($item, $clean, true)) {
                $clean[] = $item;
                if (count($clean) >= 8) {
                    break;
                }
            }
        }
        return $clean;
    }

    private function decodeTransports(string $json): array
    {
        $decoded = json_decode($json, true);
        return $this->sanitizeTransports($decoded);
    }

    private function view(array $row): array
    {
        return [
            'id' => (string) $row['id'],
            'name' => (string) $row['name'],
            'alg' => (int) $row['alg'],
            'transports' => $this->decodeTransports((string) ($row['transports_json'] ?? '[]')),
            'last_used_at' => $row['last_used_at'],
            'created_at' => (string) $row['created_at'],
        ];
    }
}
