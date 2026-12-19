<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\HttpError;
use Gallery\Storage\StorageManager;
use Gallery\ZipStreamer;
use PDO;

/** ACL-checked streaming ZIP archive export for albums and selected images. */
final class ExportModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path !== '/api/export/zip') {
            return false;
        }
        $this->app->requireFeature('zip_export');
        if ($method !== 'POST') {
            throw new HttpError(405, '打包导出仅支持 POST 请求');
        }
        $this->exportZip();
    }

    private function exportZip(): never
    {
        $this->app->authorizeMutation(true);
        $input = $this->app->input();
        if ($input === [] || array_diff(array_keys($input), ['album_id', 'image_ids']) !== []) {
            throw new HttpError(422, '请提供 album_id 或 image_ids 参数');
        }
        $hasAlbum = array_key_exists('album_id', $input) && $input['album_id'] !== null && $input['album_id'] !== '';
        $hasImages = array_key_exists('image_ids', $input) && $input['image_ids'] !== null;
        if ($hasAlbum === $hasImages) {
            throw new HttpError(422, '请只选择按相册导出或按图片列表导出');
        }

        $maxFiles = max(1, (int) ($this->app->config['zip_export_max_files'] ?? 100));
        $maxBytes = max(1, (int) ($this->app->config['zip_export_max_bytes'] ?? (512 * 1024 * 1024)));

        $exportRows = [];
        $totalBytes = 0;

        if ($hasAlbum) {
            $this->app->requireFeature('albums');
            $albumId = $input['album_id'];
            if (!is_string($albumId) || !preg_match('/^[a-f0-9]{20}$/D', $albumId)) {
                throw new HttpError(422, '相册标识无效');
            }
            $album = $this->app->albumRecord($albumId);
            if (!$album || !$this->app->albumVisible($album)) {
                throw new HttpError(404, '未找到该相册或无权导出');
            }
            $stmt = $this->app->db->prepare(
                'SELECT * FROM images WHERE album_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id DESC'
            );
            $stmt->execute([$albumId]);
            while ($row = $stmt->fetch(PDO::FETCH_ASSOC)) {
                if (($row['deleted_at'] ?? null) !== null || !$this->app->imageVisible($row)) {
                    continue;
                }
                $exportRows[] = $row;
                if (count($exportRows) > $maxFiles) {
                    $stmt->closeCursor();
                    throw new HttpError(422, '单次最多打包导出 ' . $maxFiles . ' 个文件');
                }
                $totalBytes += max(0, (int) ($row['size'] ?? 0));
                if ($totalBytes > $maxBytes) {
                    $stmt->closeCursor();
                    throw new HttpError(413, '导出文件总大小超过限制');
                }
            }
            $stmt->closeCursor();
            if ($exportRows === []) {
                throw new HttpError(422, '该相册中没有可导出的可见图片');
            }
            $downloadName = ($album['title'] ?: ('album-' . $albumId)) . '.zip';
        } else {
            $ids = $input['image_ids'];
            if (!is_array($ids) || !array_is_list($ids) || $ids === []) {
                throw new HttpError(422, '请选择至少一张图片');
            }
            if (count($ids) > $maxFiles) {
                throw new HttpError(422, '单次最多打包导出 ' . $maxFiles . ' 个文件');
            }
            foreach ($ids as $id) {
                if (!is_string($id) || !preg_match('/^[a-f0-9]{20}$/D', $id)) {
                    throw new HttpError(422, '图片标识无效');
                }
            }
            if (count(array_unique($ids)) !== count($ids)) {
                throw new HttpError(422, '图片选择中包含重复项');
            }

            $marks = implode(',', array_fill(0, count($ids), '?'));
            $stmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($marks)");
            $stmt->execute($ids);
            $rowsById = [];
            foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
                $rowsById[$row['id']] = $row;
            }
            $stmt->closeCursor();

            if (count($rowsById) !== count($ids)) {
                throw new HttpError(404, '所选图片中包含无权访问或已删除的图片');
            }
            foreach ($ids as $id) {
                $row = $rowsById[$id] ?? null;
                if ($row === null || ($row['deleted_at'] ?? null) !== null || !$this->app->imageVisible($row)) {
                    throw new HttpError(404, '所选图片中包含无权访问或已删除的图片');
                }
                $totalBytes += max(0, (int) ($row['size'] ?? 0));
                if ($totalBytes > $maxBytes) {
                    throw new HttpError(413, '导出文件总大小超过限制');
                }
                $exportRows[] = $row;
            }

            $downloadName = count($exportRows) === 1
                ? ((string) ($exportRows[0]['title'] ?: $exportRows[0]['id'])) . '.zip'
                : 'pagenest-export-' . gmdate('Ymd-His') . '.zip';
        }

        ZipStreamer::stream(new StorageManager($this->app), $exportRows, $downloadName, $maxBytes);
    }
}
