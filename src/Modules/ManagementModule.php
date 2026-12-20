<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\AdminSettings;
use Gallery\AuditLog;
use Gallery\AuthSession;
use Gallery\StatsRepair;
use Gallery\HttpError;
use Gallery\MediaPolicy;
use Gallery\PageContent;
use Gallery\Roles;
use Gallery\StorageGovernance;
use Gallery\StorageQuota;
use Gallery\Webhooks;
use PDO;
use PDOException;

final class ManagementModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ((new ContentPagesModule($this->app))->handle($method, $path)) return true;
        if (preg_match('#^/api/pages/([a-z0-9][a-z0-9-]{0,79})$#D', $path, $matches)) {
            $this->app->requireFeature('custom_pages');
            if ($method !== 'GET') {
                throw new HttpError(405, '页面仅支持 GET 请求');
            }
            $query = $this->app->db->prepare("SELECT slug,title,body,format,updated_at FROM pages WHERE slug = ? AND status = 'published'");
            $query->execute([$matches[1]]);
            $page = $query->fetch();
            if (!$page) {
                throw new HttpError(404, '未找到该页面');
            }
            $this->app->json(['page' => PageContent::view($page)]);
        }
        if (!str_starts_with($path, '/api/manage/')) {
            return false;
        }
        Roles::requireManager($this->app);
        if ($method === 'GET' && $path === '/api/manage/overview') {
            $totals = [
                'users' => Roles::current($this->app) === 'admin' ? (int) $this->app->db->query('SELECT COUNT(*) FROM users')->fetchColumn() : null,
                'images' => (int) $this->app->db->query('SELECT COUNT(*) FROM images WHERE deleted_at IS NULL')->fetchColumn(),
                'albums' => (int) $this->app->db->query('SELECT COUNT(*) FROM albums')->fetchColumn(),
                'pending' => (int) $this->app->db->query("SELECT COUNT(*) FROM images WHERE deleted_at IS NULL AND moderation_status = 'pending'")->fetchColumn(),
                'bytes' => (int) $this->app->db->query('SELECT COALESCE(SUM(size),0) FROM images WHERE deleted_at IS NULL')->fetchColumn(),
            ];
            $this->app->json(['totals' => $totals, 'settings' => (new MediaPolicy($this->app))->settings()]);
        }
        if ($method === 'GET' && $path === '/api/manage/images') {
            $this->images();
        }
        if ($path === '/api/manage/images/moderate') {
            $this->app->requireFeature('moderation');
            if ($method !== 'POST') {
                throw new HttpError(405, '审核需要 POST 请求');
            }
            $this->moderate();
        }
        // Content managers cannot see account email addresses, change roles,
        // configure the site, edit pages or control network access.
        Roles::requireAdmin($this->app);
        if ($path === '/api/manage/users' && $method === 'GET') {
            $this->users();
        }
        if (preg_match('#^/api/manage/users/([a-f0-9]{20})/quota$#D', $path, $matches) && $method === 'PATCH') {
            $this->updateUserQuota($matches[1]);
        }
        if (preg_match('#^/api/manage/users/([a-f0-9]{20})$#D', $path, $matches) && $method === 'PATCH') {
            $this->updateUser($matches[1]);
        }
        if ($path === '/api/manage/settings') {
            AuthSession::browser($this->app);
            $policy = new MediaPolicy($this->app);
            if ($method === 'GET') {
                $this->app->json(['settings' => $policy->settings()]);
            }
            if ($method === 'PATCH') {
                $this->app->authorizeMutation();
                $this->app->json(['settings' => $policy->updateSettings($this->app->input())]);
            }
        }
        if ($path === '/api/manage/storage') {
            AuthSession::browser($this->app);
            if ($method !== 'GET') throw new HttpError(405, '存储状态仅支持 GET 请求');
            $this->app->json([
                'storage' => (new AdminSettings($this->app))->storageStatus(),
                'analytics' => (new StorageGovernance($this->app))->adminAnalytics(),
            ]);
        }
        if ($path === '/api/manage/storage/near-duplicates') {
            AuthSession::browser($this->app);
            if ($method !== 'GET') throw new HttpError(405, '视觉相似检测仅支持 GET 请求');
            $thresholdRaw = $_GET['threshold'] ?? '8';
            if (!is_string($thresholdRaw) || !preg_match('/^(?:0|[1-9][0-9]*)$/D', $thresholdRaw) || (int) $thresholdRaw > 24) {
                throw new HttpError(422, '相似度阈值需为 0–24 的整数');
            }
            $threshold = (int) $thresholdRaw;
            $groups = (new StorageGovernance($this->app))->nearDuplicateGroups(null, $threshold, 50);
            $this->app->json([
                'threshold' => $threshold,
                'groups' => $groups,
            ]);
        }
        if ($path === '/api/manage/storage/dedupe') {
            if ($method !== 'POST') throw new HttpError(405, '重复文件清理需要 POST 请求');
            $this->dedupeStorage();
        }
        if ($path === '/api/manage/audit') {
            if ($method !== 'GET') throw new HttpError(405, '审计日志仅支持 GET 请求');
            $this->app->json(AuditLog::query($this->app, $_GET));
        }
        if ($path === '/api/manage/audit/export') {
            AuthSession::browser($this->app);
            if ($method !== 'GET') throw new HttpError(405, '审计日志导出仅支持 GET 请求');
            AuditLog::export($this->app, $_GET);
        }
        if ($path === '/api/manage/maintenance') {
            AuthSession::browser($this->app);
            $stats = new StatsRepair($this->app);
            if ($method === 'GET') $this->app->json(['maintenance' => $stats->inspect()]);
            if ($method !== 'POST') throw new HttpError(405, '统计维护仅支持 GET 或 POST 请求');
            $this->app->authorizeMutation();
            $input = $this->app->input();
            if (array_keys($input) !== ['execute'] || !is_bool($input['execute'])) {
                throw new HttpError(422, '请明确指定布尔值 execute；仅重建统计快照，不处理媒体');
            }
            $this->app->json(['maintenance' => $stats->rebuild($input['execute'])]);
        }
        if ($path === '/api/manage/pages' || preg_match('#^/api/manage/pages/([a-f0-9]{20})$#D', $path, $matches)) {
            AuthSession::browser($this->app);
            $this->app->requireFeature('custom_pages');
            $id = $matches[1] ?? null;
            if ($id === null && $method === 'GET') {
                $query = $this->app->db->query('SELECT * FROM pages ORDER BY updated_at DESC,id DESC LIMIT 200');
                $this->app->json(['items' => $query->fetchAll()]);
            }
            if (($id === null && $method === 'POST') || ($id !== null && $method === 'PATCH')) {
                $this->savePage($id);
            }
            if ($id !== null && $method === 'DELETE') {
                $this->app->authorizeMutation();
                $query = $this->app->db->prepare('DELETE FROM pages WHERE id = ?');
                $query->execute([$id]);
                if ($query->rowCount() !== 1) {
                    throw new HttpError(404, '未找到该页面');
                }
                AuditLog::record($this->app, 'page.delete', 'page', $id);
                $this->app->json(['ok' => true]);
            }
            throw new HttpError(405, '此页面接口不支持该方法');
        }
        if ($path === '/api/manage/ip-bans' || preg_match('#^/api/manage/ip-bans/([^/]+)$#D', $path, $matches)) {
            $this->app->requireFeature('ip_bans');
            $ip = isset($matches[1]) ? rawurldecode($matches[1]) : null;
            if ($ip === null && $method === 'GET') {
                $query = $this->app->db->query('SELECT ip,reason,expires_at,created_at FROM ip_bans ORDER BY created_at DESC LIMIT 1000');
                $this->app->json(['items' => $query->fetchAll()]);
            }
            if ($ip === null && $method === 'POST') {
                $this->saveIpBan();
            }
            if ($ip !== null && $method === 'DELETE') {
                $this->app->authorizeMutation();
                $ip = $this->ip($ip);
                $query = $this->app->db->prepare('DELETE FROM ip_bans WHERE ip = ?');
                $query->execute([$ip]);
                if ($query->rowCount() !== 1) {
                    throw new HttpError(404, '未找到该封禁记录');
                }
                AuditLog::record($this->app, 'ip_ban.delete', 'ip_ban', $ip);
                $this->app->json(['ok' => true]);
            }
            throw new HttpError(405, '此封禁接口不支持该方法');
        }
        throw new HttpError(404, '未找到该管理接口');
    }

    private function images(): never
    {
        [$page, $q] = $this->listingInput();
        $status = $_GET['status'] ?? 'all';
        if (!is_string($status) || !in_array($status, ['all', 'approved', 'pending', 'rejected'], true)) {
            throw new HttpError(422, '审核状态无效');
        }
        $where = ['i.deleted_at IS NULL'];
        $params = [];
        if ($status !== 'all') {
            $where[] = 'i.moderation_status = ?';
            $params[] = $status;
        }
        if ($q !== '') {
            $where[] = "(i.title LIKE ? ESCAPE '\\' OR i.filename LIKE ? ESCAPE '\\' OR u.username LIKE ? ESCAPE '\\')";
            $search = '%' . strtr($q, ['\\' => '\\\\', '%' => '\\%', '_' => '\\_']) . '%';
            array_push($params, $search, $search, $search);
        }
        $from = ' FROM images i LEFT JOIN users u ON u.id=i.user_id WHERE ' . implode(' AND ', $where);
        $query = $this->app->db->prepare('SELECT COUNT(*)' . $from);
        $query->execute($params);
        $total = (int) $query->fetchColumn();
        $query = $this->app->db->prepare('SELECT i.id,i.user_id,i.title,i.filename,i.size,i.visibility,i.moderation_status,i.created_at,u.username' . $from . ' ORDER BY i.created_at DESC,i.id DESC LIMIT 24 OFFSET ' . (($page - 1) * 24));
        $query->execute($params);
        $items = $query->fetchAll();
        foreach ($items as &$item) {
            $item['size'] = (int) $item['size'];
            // These URLs are returned only behind the staff permission gate;
            // the media/viewer routes independently re-check that permission.
            $item['url_viewer'] = '/image/' . $item['id'];
            $item['thumb_url'] = '/media/' . $item['id'] . '/thumb';
        }
        $this->app->json(['items' => $items, 'page' => $page, 'pages' => max(1, (int) ceil($total / 24)), 'total' => $total]);
    }

    private function users(): never
    {
        [$page, $q] = $this->listingInput();
        $where = '';
        $params = [];
        if ($q !== '') {
            $where = " WHERE username LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\'";
            $search = '%' . strtr($q, ['\\' => '\\\\', '%' => '\\%', '_' => '\\_']) . '%';
            $params = [$search, $search, $search];
        }
        $query = $this->app->db->prepare('SELECT COUNT(*) FROM users' . $where);
        $query->execute($params);
        $total = (int) $query->fetchColumn();
        $query = $this->app->db->prepare('SELECT id,username,email,display_name,role,status,quota_bytes,created_at FROM users' . $where . ' ORDER BY created_at DESC,id DESC LIMIT 24 OFFSET ' . (($page - 1) * 24));
        $query->execute($params);
        $items = $query->fetchAll(PDO::FETCH_ASSOC);
        $defaultQuota = StorageQuota::defaultQuotaBytes($this->app);
        $usageByUser = [];
        if ($items !== []) {
            $userIds = array_column($items, 'id');
            $marks = implode(',', array_fill(0, count($userIds), '?'));
            $usageStmt = $this->app->db->prepare(
                'SELECT user_id, COALESCE(SUM(size),0) AS used_bytes,'
                . ' COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN size ELSE 0 END),0) AS active_bytes,'
                . ' COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN size ELSE 0 END),0) AS trash_bytes'
                . " FROM images WHERE user_id IN ($marks) GROUP BY user_id"
            );
            $usageStmt->execute($userIds);
            foreach ($usageStmt->fetchAll(PDO::FETCH_ASSOC) as $uRow) {
                $usageByUser[$uRow['user_id']] = $uRow;
            }
        }
        foreach ($items as &$item) {
            $uStats = $usageByUser[$item['id']] ?? [];
            $userQuota = $item['quota_bytes'] === null ? null : max(0, (int) $item['quota_bytes']);
            $resolved = StorageQuota::resolveLimit($userQuota, $defaultQuota);
            $item['quota_bytes'] = $userQuota;
            $item['used_bytes'] = (int) ($uStats['used_bytes'] ?? 0);
            $item['active_bytes'] = (int) ($uStats['active_bytes'] ?? 0);
            $item['trash_bytes'] = (int) ($uStats['trash_bytes'] ?? 0);
            $item['effective_quota_bytes'] = $resolved['limit_bytes'];
            $item['quota_source'] = $resolved['source'];
        }
        unset($item);
        $this->app->json(['items' => $items, 'page' => $page, 'pages' => max(1, (int) ceil($total / 24)), 'total' => $total, 'default_quota_bytes' => $defaultQuota]);
    }

    private function moderate(): never
    {
        $this->app->authorizeMutation();
        $input = $this->app->input();
        $ids = $input['ids'] ?? null;
        $action = $input['action'] ?? null;
        if (!is_array($ids) || !array_is_list($ids) || count($ids) < 1 || count($ids) > 100 || !in_array($action, ['approve', 'reject'], true)
            || count(array_unique($ids, SORT_REGULAR)) !== count($ids)) {
            throw new HttpError(422, '请选择 1–100 个不同的图片及有效审核操作');
        }
        foreach ($ids as $id) {
            if (!is_string($id) || !preg_match('/^[a-f0-9]{20}$/D', $id)) {
                throw new HttpError(422, '图片标识无效');
            }
        }
        $marks = implode(',', array_fill(0, count($ids), '?'));
        $this->app->db->beginTransaction();
        try {
            $query = $this->app->db->prepare('SELECT COUNT(*) FROM images WHERE id IN (' . $marks . ') AND deleted_at IS NULL');
            $query->execute($ids);
            if ((int) $query->fetchColumn() !== count($ids)) {
                throw new HttpError(404, '图片已删除或不存在，请刷新列表');
            }
            $query = $this->app->db->prepare('UPDATE images SET moderation_status=?,updated_at=? WHERE id IN (' . $marks . ') AND deleted_at IS NULL');
            $query->execute([$action === 'approve' ? 'approved' : 'rejected', $this->app->now(), ...$ids]);
            AuditLog::record($this->app, $action === 'approve' ? 'moderation.approve' : 'moderation.reject', 'image', count($ids) === 1 ? $ids[0] : '', [
                'ids' => $ids,
                'count' => count($ids),
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        Webhooks::dispatch($this->app, 'image.moderated', [
            'action' => $action,
            'status' => $action === 'approve' ? 'approved' : 'rejected',
            'image_id' => count($ids) === 1 ? $ids[0] : '',
            'image_ids' => $ids,
            'count' => count($ids),
            'actor_id' => $this->app->user['id'] ?? null,
            'actor_username' => $this->app->user['username'] ?? '',
        ]);
        $this->app->json(['count' => count($ids)]);
    }

    private function updateUser(string $id): never
    {
        $this->app->authorizeMutation();
        $input = $this->app->input();
        if ($input === [] || array_diff(array_keys($input), ['role', 'status']) !== []) {
            throw new HttpError(422, '只可修改用户角色或状态');
        }
        if ((isset($input['role']) && !in_array($input['role'], ['user', 'manager', 'admin'], true))
            || (array_key_exists('role', $input) && !is_string($input['role']))
            || (isset($input['status']) && !in_array($input['status'], ['active', 'disabled'], true))
            || (array_key_exists('status', $input) && !is_string($input['status']))) {
            throw new HttpError(422, '用户角色或状态无效');
        }
        $this->app->db->exec('BEGIN IMMEDIATE');
        try {
            $query = $this->app->db->prepare('SELECT id,username,email,display_name,role,status,created_at FROM users WHERE id=?');
            $query->execute([$id]);
            $user = $query->fetch();
            if (!$user) {
                throw new HttpError(404, '未找到该用户');
            }
            $role = $input['role'] ?? $user['role'];
            $status = $input['status'] ?? $user['status'];
            if ($id === $this->app->user['id'] && $status === 'disabled') {
                throw new HttpError(409, '不能停用当前管理员账号');
            }
            if ($user['role'] === 'admin' && $user['status'] === 'active' && ($role !== 'admin' || $status !== 'active')) {
                $count = (int) $this->app->db->query("SELECT COUNT(*) FROM users WHERE role='admin' AND status='active'")->fetchColumn();
                if ($count <= 1) {
                    throw new HttpError(409, '至少需要保留一个可用管理员');
                }
            }
            $query = $this->app->db->prepare('UPDATE users SET role=?,status=?,session_version=session_version+CASE WHEN role<>? OR status<>? THEN 1 ELSE 0 END WHERE id=?');
            $query->execute([$role, $status, $role, $status, $id]);
            if ($role !== $user['role'] || $status !== $user['status']) {
                \Gallery\UserSessions::revokeAllForUser($this->app->db, $id, $this->app->now());
            }
            $auditAction = $status !== $user['status']
                ? ($status === 'disabled' ? 'user.disable' : 'user.enable')
                : ($role !== $user['role'] ? 'user.role_change' : 'user.update');
            AuditLog::record($this->app, $auditAction, 'user', $id, [
                'username' => $user['username'],
                'previous_role' => $user['role'],
                'role' => $role,
                'previous_status' => $user['status'],
                'status' => $status,
            ]);
            $this->app->db->exec('COMMIT');
        } catch (\Throwable $error) {
            $this->app->db->exec('ROLLBACK');
            throw $error;
        }
        $user['role'] = $role;
        $user['status'] = $status;
        $this->app->json(['user' => $user]);
    }

    private function savePage(?string $id): never
    {
        $this->app->authorizeMutation();
        $input = $this->app->input();
        if ($input === [] || array_diff(array_keys($input), ['slug', 'title', 'body', 'status', 'format']) !== []) {
            throw new HttpError(422, '页面字段无效');
        }
        $existing = null;
        if ($id !== null) {
            $query = $this->app->db->prepare('SELECT * FROM pages WHERE id=?');
            $query->execute([$id]);
            $existing = $query->fetch();
            if (!$existing) {
                throw new HttpError(404, '未找到该页面');
            }
        }
        $slug = $input['slug'] ?? $existing['slug'] ?? null;
        $title = $this->text($input['title'] ?? $existing['title'] ?? null, 200, '标题');
        $body = PageContent::validate($input['body'] ?? $existing['body'] ?? '');
        $format = PageContent::format($input['format'] ?? $existing['format'] ?? 'plain');
        $status = $input['status'] ?? $existing['status'] ?? 'draft';
        if (!is_string($slug) || !preg_match('/^[a-z0-9][a-z0-9-]{0,79}$/D', $slug) || !in_array($status, ['draft', 'published'], true)) {
            throw new HttpError(422, '页面路径需为小写字母、数字或短横线，状态需为草稿或已发布');
        }
        $now = $this->app->now();
        try {
            if ($id === null) {
                $id = $this->app->id();
                $query = $this->app->db->prepare('INSERT INTO pages(id,slug,title,body,status,created_at,updated_at,format) VALUES (?,?,?,?,?,?,?,?)');
                $query->execute([$id, $slug, $title, $body, $status, $now, $now, $format]);
            } else {
                $query = $this->app->db->prepare('UPDATE pages SET slug=?,title=?,body=?,status=?,updated_at=?,format=? WHERE id=?');
                $query->execute([$slug, $title, $body, $status, $now, $format, $id]);
            }
        } catch (PDOException $error) {
            if (($error->errorInfo[1] ?? null) === 19) {
                throw new HttpError(409, '该页面路径已使用');
            }
            throw $error;
        }
        $query = $this->app->db->prepare('SELECT * FROM pages WHERE id=?');
        $query->execute([$id]);
        AuditLog::record($this->app, $existing === null ? 'page.create' : 'page.update', 'page', $id, ['slug' => $slug, 'status' => $status]);
        $this->app->json(['page' => PageContent::view($query->fetch())], $existing === null ? 201 : 200);
    }

    private function updateUserQuota(string $id): never
    {
        $this->app->authorizeMutation();
        $input = $this->app->input();
        if (!array_key_exists('quota_bytes', $input) || array_diff(array_keys($input), ['quota_bytes']) !== []) {
            throw new HttpError(422, '仅支持修改 quota_bytes 配额字段');
        }
        $quota = $input['quota_bytes'];
        if ($quota !== null && (!is_int($quota) || $quota < 0 || $quota > StorageQuota::MAX_QUOTA_BYTES)) {
            throw new HttpError(422, '配额需为 null（继承站点默认）或有效非负字节数');
        }
        $this->app->db->beginTransaction();
        try {
            $query = $this->app->db->prepare('SELECT id,username,email,display_name,role,status,quota_bytes,created_at FROM users WHERE id=?');
            $query->execute([$id]);
            $user = $query->fetch(PDO::FETCH_ASSOC);
            if (!$user) {
                throw new HttpError(404, '未找到该用户');
            }
            $prevQuota = $user['quota_bytes'] === null ? null : (int) $user['quota_bytes'];
            $update = $this->app->db->prepare('UPDATE users SET quota_bytes = ? WHERE id = ?');
            $update->execute([$quota, $id]);
            AuditLog::record($this->app, 'user.quota_update', 'user', $id, [
                'username' => $user['username'],
                'previous_quota_bytes' => $prevQuota,
                'quota_bytes' => $quota,
            ]);
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }
        $user['quota_bytes'] = $quota;
        $usage = StorageQuota::userUsage($this->app, $id);
        $user['used_bytes'] = $usage['used_bytes'];
        $user['active_bytes'] = $usage['active_bytes'];
        $user['trash_bytes'] = $usage['trash_bytes'];
        $user['effective_quota_bytes'] = $usage['limit_bytes'];
        $user['quota_source'] = $usage['source'];
        $this->app->json(['user' => $user, 'quota' => $usage]);
    }

    private function dedupeStorage(): never
    {
        $this->app->authorizeMutation();
        $input = $this->app->input();
        if (array_diff(array_keys($input), ['sha256', 'user_id', 'keep_id']) !== []) {
            throw new HttpError(422, '重复文件合并参数无效');
        }
        $sha256 = $input['sha256'] ?? null;
        if (!is_string($sha256) || !preg_match('/^[a-f0-9]{64}$/iD', $sha256)) {
            throw new HttpError(422, '文件指纹（sha256）格式无效');
        }
        $targetUserId = $input['user_id'] ?? $this->app->user['id'];
        if (!is_string($targetUserId) || !preg_match('/^[a-f0-9]{20}$/D', $targetUserId)) {
            throw new HttpError(422, '用户标识无效');
        }
        $keepId = $input['keep_id'] ?? null;
        if ($keepId !== null && (!is_string($keepId) || !preg_match('/^[a-f0-9]{20}$/D', $keepId))) {
            throw new HttpError(422, '保留图片标识无效');
        }
        $result = (new StorageGovernance($this->app))->dedupeGroup($targetUserId, strtolower($sha256), $keepId);
        $this->app->json(['dedupe' => $result]);
    }

    private function saveIpBan(): never
    {
        $this->app->authorizeMutation();
        $input = $this->app->input();
        if (array_diff(array_keys($input), ['ip', 'reason', 'expires_at']) !== []) {
            throw new HttpError(422, '封禁字段无效');
        }
        $ip = $this->ip($input['ip'] ?? null);
        if ($ip === $this->app->clientAddress()) {
            throw new HttpError(409, '不能通过此页面封禁当前管理来源');
        }
        $reason = $this->text($input['reason'] ?? '', 500, '原因', true);
        $expires = $input['expires_at'] ?? null;
        if ($expires !== null && $expires !== '') {
            if (!is_string($expires) || !preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/D', $expires)) {
                throw new HttpError(422, '到期时间需为带时区的 ISO 8601 日期');
            }
            try {
                $date = new \DateTimeImmutable($expires);
                $dateErrors = \DateTimeImmutable::getLastErrors();
                if (is_array($dateErrors) && ($dateErrors['warning_count'] > 0 || $dateErrors['error_count'] > 0)) {
                    throw new \Exception('Invalid expiry');
                }
                if ($date->getTimestamp() <= time()) {
                    throw new \Exception('Past expiry');
                }
                $expires = $date->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s\Z');
            } catch (\Exception) {
                throw new HttpError(422, '请设置有效的未来到期时间');
            }
        } else {
            $expires = null;
        }
        $query = $this->app->db->prepare('INSERT INTO ip_bans(ip,reason,expires_at,created_at) VALUES (?,?,?,?) ON CONFLICT(ip) DO UPDATE SET reason=excluded.reason,expires_at=excluded.expires_at');
        $query->execute([$ip, $reason, $expires, $this->app->now()]);
        AuditLog::record($this->app, 'ip_ban.create', 'ip_ban', $ip, ['reason' => $reason, 'expires_at' => $expires]);
        $this->app->json(['ip_ban' => ['ip' => $ip, 'reason' => $reason, 'expires_at' => $expires]], 201);
    }

    private function listingInput(): array
    {
        $page = $_GET['page'] ?? '1';
        if (!is_string($page) || !preg_match('/^[1-9][0-9]{0,5}$/D', $page)) {
            throw new HttpError(422, '页码无效');
        }
        return [(int) $page, $this->text($_GET['q'] ?? '', 200, '搜索词', true)];
    }

    private function text(mixed $value, int $max, string $label, bool $empty = false): string
    {
        if (!is_string($value) || !mb_check_encoding($value, 'UTF-8') || str_contains($value, "\0") || mb_strlen($value, 'UTF-8') > $max) {
            throw new HttpError(422, $label . '格式或长度无效');
        }
        $value = trim($value);
        if (!$empty && $value === '') {
            throw new HttpError(422, $label . '不能为空');
        }
        return $value;
    }

    private function ip(mixed $value): string
    {
        if (!is_string($value) || filter_var($value, FILTER_VALIDATE_IP) === false) {
            throw new HttpError(422, '请输入完整有效的 IPv4 或 IPv6 地址');
        }
        return inet_ntop(inet_pton($value)) ?: $value;
    }
}
