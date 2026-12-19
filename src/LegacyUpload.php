<?php
declare(strict_types=1);

namespace Gallery;

use Closure;
use Gallery\Storage\StorageManager;

/** Explicit compatibility surface, independent of the original application's code. */
final class LegacyUpload
{
    public function __construct(private readonly App $app) {}

    public function handle(string $method, string $path): never
    {
        try {
            $this->app->requireFeature('uploads');
            if ($path === '/api/1/upload') $this->app->requireFeature('api_v1');
            if ($method !== 'POST') throw new HttpError(405, '上传兼容接口需要 POST 请求');
            $input = $this->app->input();
            if ($path === '/api/1/upload') {
                $key = $_SERVER['HTTP_X_API_KEY'] ?? $input['key'] ?? $_GET['key'] ?? null;
                if ($key !== null && !is_string($key)) throw new HttpError(401, 'API 密钥格式无效');
                if ($key !== null) $this->app->resolveApiKey($key); else $this->app->resolveApiKey();
                if (!$this->app->apiAuthenticated) throw new HttpError(401, '请提供有效的 X-API-Key、Bearer 或 key 参数');
                $this->app->requireApiScope('upload');
                $this->app->authorizeMutation();
                $this->uploadResponse($input, false);
            }
            // /json historically belongs to the browser uploader. An explicit
            // Bearer still obeys normal active-user/key checks, never guest keys.
            $this->app->resolveApiKey();
            $this->privateGate();
            if (is_string($input['auth_token'] ?? null) && !isset($_POST['csrf'])) $_POST['csrf'] = $input['auth_token'];
            if (is_string($input['csrf'] ?? null) && !isset($_POST['csrf'])) $_POST['csrf'] = $input['csrf'];
            $this->app->authorizeMutation(true);
            $action = $input['action'] ?? $_SERVER['HTTP_X_ACTION'] ?? null;
            if (!is_string($action)) throw new HttpError(422, '请指定上传兼容动作');
            if ($action === 'upload') {
                $this->app->requireApiScope('upload');
                $type = $input['type'] ?? 'image';
                if (!is_string($type) || !in_array($type, ['image','file'], true) || isset($input['what'])) {
                    throw new HttpError(422, '此兼容入口只处理图库图片上传');
                }
                $this->uploadResponse($input, true);
            }
            if ($action === 'list') {
                $this->app->requireApiScope('read');
                $this->guestList($input);
            }
            if ($action === 'delete') {
                $this->app->requireApiScope('manage');
                $this->deleteAction($input);
            }
            throw new HttpError(422, '尚不支持此旧版内部动作');
        } catch (HttpError $error) {
            $this->app->json(['status_code' => $error->status,
                'error' => ['message' => $error->getMessage(), 'code' => $error->status], 'status_txt' => 'ERROR'], $error->status);
        }
    }

    private function privateGate(): void
    {
        if (($this->app->config['site']['private'] ?? false) && $this->app->user === null) {
            throw new HttpError(401, '请先登录以访问本站内容');
        }
    }

    /** Normalize only known aliases; never interpret a source as a local path. */
    public static function options(array $input): array
    {
        $fields = ['title','description','visibility','album_id','tags','category_id','expires_at','expires_in',
            'sensitive','deduplicate','exif_mode','is_panorama'];
        $options = array_intersect_key($input, array_flip($fields));
        if (!isset($options['title']) && array_key_exists('name', $input)) $options['title'] = $input['name'];
        if (!isset($options['album_id']) && array_key_exists('album', $input)) $options['album_id'] = $input['album'];
        if (!isset($options['visibility']) && array_key_exists('privacy', $input)) {
            $privacy = $input['privacy'];
            if (!is_string($privacy) || !isset(['public' => 1,'private' => 1,'private_but_link' => 1,'unlisted' => 1][$privacy])) {
                throw new HttpError(422, '旧版可见范围无效');
            }
            $options['visibility'] = $privacy === 'private_but_link' ? 'unlisted' : $privacy;
        }
        if (array_key_exists('nsfw', $input)) {
            if (array_key_exists('sensitive', $input)) throw new HttpError(422, '请只指定一种敏感内容字段');
            $options['sensitive'] = MediaDetails::boolean($input['nsfw'], '敏感内容');
        }
        if (array_key_exists('expiration', $input)) {
            if (array_key_exists('expires_at', $input) || array_key_exists('expires_in', $input)) throw new HttpError(422, '请只指定一种到期字段');
            $seconds = $input['expiration'];
            if (is_int($seconds)) $seconds = (string) $seconds;
            if ($seconds === null || $seconds === '') $seconds = '0';
            if (!is_string($seconds) || !preg_match('/^(?:0|[1-9][0-9]{0,8})$/D', $seconds)
                || (int) $seconds > 315_360_000) throw new HttpError(422, '到期秒数需要在十年以内');
            $options['expires_at'] = (int) $seconds === 0 ? null : gmdate('Y-m-d\TH:i:s\Z', time() + (int) $seconds);
        }
        if (isset($input['width']) && $input['width'] !== '' && $input['width'] !== '0' && $input['width'] !== 0) {
            throw new HttpError(422, '此兼容入口尚不支持按 width 缩放原文件');
        }
        return $options;
    }

    /** The optional fetcher/callback are trusted PHP dependencies, never HTTP configuration. */
    public function store(array $input, ?Closure $onStored = null, ?RemoteImageFetcher $fetcher = null): array
    {
        $uploads = new UploadService($this->app);
        $options = self::options($input);
        $uploads->visibility($options['visibility'] ?? 'public');
        $uploads->albumId($options['album_id'] ?? null);
        $uploads->text($options['description'] ?? '', 5000, '描述');
        if (array_key_exists('title', $options)) $uploads->text($options['title'], 200, '标题');
        (new ContentMetadata($this->app))->validateInput($options);
        (new MediaDetails($this->app))->validateUpload($options);
        if (isset($_FILES['files']) || isset($_FILES['source'])) {
            if (isset($input['source']) || isset($input['image'])) throw new HttpError(422, '请只提供一种图片来源');
            $files = $uploads->files();
            if (count($files) !== 1) throw new HttpError(422, '兼容上传接口每次仅接受一个文件');
            return $uploads->upload($files, $options, $onStored);
        }
        if (isset($input['source'], $input['image'])) throw new HttpError(422, '请只提供 source 或 image 中的一种');
        $source = $input['source'] ?? $input['image'] ?? null;
        if (!is_string($source) || $source === '') throw new HttpError(422, '请提供 multipart 文件、Base64 或公网图片 URL');
        if (preg_match('#^https?://#i', $source)) {
            $this->app->requireFeature('remote_uploads');
            if ($this->app->user === null) $this->app->requireFeature('guest_uploads');
            AuthSession::rateLimit($this->app, 'remote-fetch-ip', $this->app->clientAddress(), 10, 60);
            $fetcher ??= new RemoteImageFetcher($this->app->config['var_dir'] . '/incoming', min(10_485_760, $this->app->config['max_upload_bytes']));
            $asset = $fetcher->fetch($source);
            try {
                $mime = (new \finfo(FILEINFO_MIME_TYPE))->file($asset['path']);
                if (!is_string($mime) || !str_starts_with($mime, 'image/')) throw new HttpError(415, '网址上传只支持图片');
                return $uploads->uploadManagedFile($asset['path'], $options, $asset['filename'], $onStored);
            } finally {
                if (is_file($asset['path'])) @unlink($asset['path']);
            }
        }
        if (preg_match('#^[A-Za-z][A-Za-z0-9+.-]*://#D', $source)) throw new HttpError(422, '网址上传只支持公网 HTTP 或 HTTPS 地址');
        $maximum = intdiv($this->app->config['max_upload_bytes'] + 2, 3) * 4 + 4096;
        if (strlen($source) > $maximum) throw new HttpError(413, 'Base64 图片超过上传大小限制');
        $source = preg_replace('/\s+/', '', $source);
        return $uploads->uploadBase64($source, $options, $onStored);
    }

    private function guestIdentity(array $input, bool $create): array
    {
        $key = $input['guest_key'] ?? null;
        if ($key !== null) {
            if (!is_string($key) || !preg_match('/^[a-f0-9]{64}$/D', $key)) throw new HttpError(404, '未找到访客上传记录');
            $hash = hash('sha256', $key);
            $q = $this->app->db->prepare('SELECT 1 FROM legacy_guest_uploads WHERE guest_key_hash=? LIMIT 1');
            $q->execute([$hash]); $exists = $q->fetchColumn(); $q->closeCursor();
            if (!$exists) throw new HttpError(404, '未找到访客上传记录');
            return [$hash, null];
        }
        $hash = $_SESSION['legacy_guest_key_hash'] ?? null;
        if (is_string($hash) && preg_match('/^[a-f0-9]{64}$/D', $hash)) return [$hash, null];
        if (!$create) throw new HttpError(404, '未找到访客上传记录');
        $key = bin2hex(random_bytes(32));
        return [hash('sha256', $key), $key];
    }

    private function uploadResponse(array $input, bool $browser): never
    {
        (new AbuseProtection($this->app))->checkUpload($input);
        $format = $input['format'] ?? $_GET['format'] ?? 'json';
        if (!is_string($format) || !in_array($format, ['json','txt','redirect'], true)) throw new HttpError(422, '输出格式必须为 json、txt 或 redirect');
        $guestHash = $guestKey = null;
        if ($browser && $this->app->user === null) [$guestHash, $guestKey] = $this->guestIdentity($input, true);
        $callback = $guestHash === null ? null : function (array $rows) use ($guestHash): void {
            $q = $this->app->db->prepare('INSERT INTO legacy_guest_uploads(image_id,guest_key_hash,created_at) VALUES(?,?,?)');
            foreach ($rows as $row) {
                if ($row['user_id'] !== null) throw new \LogicException('Guest association requires unowned media.');
                $q->execute([$row['id'], $guestHash, $this->app->now()]);
            }
        };
        $result = $this->store($input, $callback);
        if ($guestHash !== null) $_SESSION['legacy_guest_key_hash'] = $guestHash;
        $row = $result['items'][0];
        $token = $result['delete_tokens'][$row['id']] ?? null;
        $image = $this->image($row, is_string($token) ? $token : null);
        if ($format === 'txt') {
            // The upload has committed. Pending moderation still returns a
            // stable viewer link rather than an error that invites reupload.
            header('Content-Type: text/plain; charset=utf-8'); echo $image['url'] ?? $image['url_viewer']; exit;
        }
        if ($format === 'redirect') {
            header('Location: ' . $this->app->baseUrl() . (new SiteRoutes($this->app))->viewer('image', $row['id'], $row['title']), true, 303); exit;
        }
        $response = ['status_code' => 200, 'success' => ['message' => 'file uploaded', 'code' => 200], 'status_txt' => 'OK'];
        $imgbb = array_key_exists('image', $input) && !array_key_exists('source', $input);
        if ($imgbb) $response['status'] = 200;
        $response[$imgbb ? 'data' : 'image'] = $image;
        if ($guestKey !== null) $response['guest_key'] = $guestKey;
        $this->app->json($response);
    }

    private function image(array $row, ?string $deleteToken = null): array
    {
        $view = $this->app->imageView($row);
        $asset = static fn(string $url, string $extension, string $mime): array => [
            'filename' => $row['id'] . '.' . $extension, 'name' => $row['id'], 'mime' => $mime, 'extension' => $extension, 'url' => $url];
        $image = array_intersect_key($row, array_flip(['id','title','description','filename','mime','extension','width','height','size','created_at','updated_at']));
        foreach (['width','height','size'] as $key) $image[$key] = (int) $image[$key];
        $image += ['id_encoded' => $row['id'], 'name' => pathinfo($row['filename'], PATHINFO_FILENAME),
            'url' => $view['url'], 'url_viewer' => $view['url_viewer'], 'display_url' => $view['medium_url'],
            'image' => $asset($view['url'], $row['extension'], $row['mime']),
            'thumb' => $asset($view['thumb_url'], 'png', 'image/png'), 'medium' => $asset($view['medium_url'], 'png', 'image/png'),
            'delete_url' => $deleteToken === null ? null : $this->app->baseUrl() . '/image/' . $row['id'] . '/delete/' . $deleteToken];
        if (($row['moderation_status'] ?? 'approved') !== 'approved') {
            unset($image['url'], $image['display_url'], $image['image']['url'], $image['thumb']['url'], $image['medium']['url']);
        }
        return $image;
    }

    private function guestList(array $input): never
    {
        if ($this->app->user !== null) throw new HttpError(409, '登录账号请使用本人图库接口');
        [$hash] = $this->guestIdentity($input, false);
        $q = $this->app->db->prepare('SELECT i.* FROM images i JOIN legacy_guest_uploads g ON g.image_id=i.id WHERE g.guest_key_hash=? AND i.user_id IS NULL AND i.deleted_at IS NULL ORDER BY i.created_at DESC,i.id DESC LIMIT 100');
        $q->execute([$hash]); $rows = $q->fetchAll(); $q->closeCursor();
        // Key possession grants deletion/management, not permission to read an
        // otherwise restricted file. Do not return inaccessible metadata.
        $rows = array_values(array_filter($rows, fn(array $row): bool => $this->app->imageVisible($row)));
        $this->app->json(['status_code' => 200,'status_txt' => 'OK','images' => array_map(fn(array $row): array => $this->image($row), $rows)]);
    }

    private function deleteAction(array $input): never
    {
        $id = $input['id'] ?? null;
        if (!is_string($id) || !preg_match('/^[a-f0-9]{20}$/D', $id)) throw new HttpError(404, '未找到可删除的图片');
        if (isset($input['delete']) && !in_array($input['delete'], ['image','file'], true)) throw new HttpError(422, '此入口只可删除图片');
        $row = $this->find($id);
        $owned = $this->app->user !== null && $row['user_id'] === $this->app->user['id'];
        if (!$owned) {
            if ($row['user_id'] !== null) throw new HttpError(404, '未找到可删除的图片');
            $token = $input['delete_token'] ?? null;
            $allowed = is_string($token) && preg_match('/^[a-f0-9]{48}$/D', $token) && is_string($row['delete_hash'])
                && hash_equals($row['delete_hash'], hash('sha256', $token));
            if (!$allowed) {
                [$hash] = $this->guestIdentity($input, false);
                $q = $this->app->db->prepare('SELECT 1 FROM legacy_guest_uploads WHERE image_id=? AND guest_key_hash=?');
                $q->execute([$id, $hash]); $allowed = (bool) $q->fetchColumn(); $q->closeCursor();
            }
            if (!$allowed) throw new HttpError(404, '未找到可删除的图片');
        }
        $this->remove($row);
        $this->app->json(['status_code' => 200,'success' => ['message' => 'image deleted','code' => 200],'status_txt' => 'OK']);
    }

    public function deletePage(string $method, string $id, string $token): never
    {
        $this->app->requireFeature('uploads');
        $this->privateGate();
        if (!in_array($method, ['GET','HEAD','POST'], true)) throw new HttpError(405, '删除链接需要 GET 或 POST 请求');
        $row = $this->find($id);
        if ($row['user_id'] !== null || !is_string($row['delete_hash']) || !hash_equals($row['delete_hash'], hash('sha256', $token))) {
            throw new HttpError(404, '未找到可删除的图片');
        }
        if ($method === 'POST') {
            $this->app->authorizeMutation(true);
            $this->remove($row);
        }
        header('Content-Type: text/html; charset=utf-8');
        header('Referrer-Policy: no-referrer');
        header('X-Robots-Tag: noindex, nofollow');
        header('X-Frame-Options: DENY');
        header("Content-Security-Policy: default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
        if ($method !== 'HEAD') {
            $escape = static fn(string $value): string => htmlspecialchars($value, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
            $message = $method === 'POST' ? '<h1>图片已删除</h1><p>图片已移除；存储清理会在后台重试未完成的任务。</p>'
                : '<h1>确认删除图片</h1><p>确认后将无法从本站恢复这张图片。</p><p>' . $escape($row['title']) . '</p>'
                    . '<form method="post"><input type="hidden" name="csrf" value="' . $escape($_SESSION['csrf']) . '"><button type="submit" class="button danger">确认删除</button></form>';
            echo '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>图片删除</title><link rel="stylesheet" href="/assets/style.css"></head><body><main class="auth-card">'
                . $message . '<p><a href="/">返回首页</a></p></main></body></html>';
        }
        exit;
    }

    private function find(string $id): array
    {
        $q = $this->app->db->prepare('SELECT * FROM images WHERE id=? AND deleted_at IS NULL'); $q->execute([$id]);
        $row = $q->fetch(); $q->closeCursor();
        if (!$row) throw new HttpError(404, '未找到可删除的图片');
        return $row;
    }

    private function remove(array $row): void
    {
        $this->app->db->beginTransaction();
        try {
            $storage = new StorageManager($this->app); $storage->queueRemoval($row);
            SearchIndex::remove($this->app->db, $row['id']);
            ShareLinks::deleteForImages($this->app->db, [$row['id']]);
            $q = $this->app->db->prepare('DELETE FROM images WHERE id=? AND user_id IS ? AND delete_hash IS ?');
            $q->execute([$row['id'], $row['user_id'], $row['delete_hash']]);
            if ($q->rowCount() !== 1) throw new HttpError(409, '图片已变化，请刷新后重试');
            $this->app->db->commit();
        } catch (\Throwable $error) {
            if ($this->app->db->inTransaction()) $this->app->db->rollBack();
            throw $error;
        }
        Webhooks::dispatch($this->app, 'image.deleted', [
            'image_id' => $row['id'],
            'image_ids' => [$row['id']],
            'count' => 1,
            'permanent' => true,
            'trashed' => false,
            'actor_id' => $this->app->user['id'] ?? null,
            'actor_username' => $this->app->user['username'] ?? 'guest',
        ]);
        try { (new StorageManager($this->app))->runCleanup(3); }
        catch (\Throwable) { error_log('Gallery: guest media cleanup remains queued.'); }
    }
}
