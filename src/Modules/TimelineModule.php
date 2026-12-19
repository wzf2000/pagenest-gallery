<?php
declare(strict_types=1);

namespace Gallery\Modules;

use Gallery\App;
use Gallery\ContentMetadata;
use Gallery\HttpError;
use Gallery\VisibleImages;
use PDO;

/** Chronological timeline endpoint grouped by capture/upload month with full ACL isolation. */
final class TimelineModule
{
    public function __construct(private readonly App $app)
    {
    }

    public function handle(string $method, string $path): bool
    {
        if ($path !== '/api/timeline') {
            return false;
        }
        $this->app->requireFeature('timeline');
        if ($method !== 'GET') {
            throw new HttpError(405, '时间轴仅支持 GET 请求');
        }
        $this->timeline();
    }

    private function timeline(): never
    {
        $scope = $_GET['scope'] ?? '';
        $media = $_GET['media'] ?? 'all';
        $month = $_GET['month'] ?? '';
        $pageStr = $_GET['page'] ?? '1';
        $perPageStr = $_GET['per_page'] ?? '24';

        if (!is_string($scope) || !in_array($scope, ['', 'public', 'mine'], true)) {
            throw new HttpError(422, '时间轴范围参数无效');
        }
        if (!is_string($media) || !in_array($media, ['all', 'image', 'video', 'panorama'], true)) {
            throw new HttpError(422, '媒体类型筛选参数无效');
        }
        if (!is_string($month)) {
            throw new HttpError(422, '月份格式无效');
        }
        if (!is_string($pageStr) || !preg_match('/^[1-9][0-9]{0,5}$/D', $pageStr)) {
            throw new HttpError(422, '分页页码无效');
        }
        if (!is_string($perPageStr) || !preg_match('/^[1-9][0-9]{0,2}$/D', $perPageStr) || (int) $perPageStr > 100) {
            throw new HttpError(422, '每页数量需为 1–100');
        }

        $mine = $scope === 'mine';
        if ($mine) {
            $this->app->requireFeature('accounts');
            $this->app->requireUser();
        }

        $monthStart = null;
        $monthEnd = null;
        $month = trim($month);
        if ($month !== '') {
            if (!preg_match('/^(\d{4})-(\d{2})$/D', $month, $m)) {
                throw new HttpError(422, '月份格式需为 YYYY-MM');
            }
            $year = (int) $m[1];
            $mon = (int) $m[2];
            if ($year < 1900 || $year > 2100 || $mon < 1 || $mon > 12) {
                throw new HttpError(422, '月份数值无效');
            }
            $monthStart = sprintf('%04d-%02d-01T00:00:00Z', $year, $mon);
            $nextYear = $mon === 12 ? $year + 1 : $year;
            $nextMon = $mon === 12 ? 1 : $mon + 1;
            $monthEnd = sprintf('%04d-%02d-01T00:00:00Z', $nextYear, $nextMon);
        }

        $page = (int) $pageStr;
        $perPage = (int) $perPageStr;
        $offset = ($page - 1) * $perPage;
        $discovery = !$mine;

        $visibility = new VisibleImages($this->app);
        [$visSql, $baseParams] = $visibility->predicate('i', $discovery);
        $baseClauses = ['(' . $visSql . ')'];
        if ($mine) {
            $baseClauses[] = 'i.user_id = ?';
            $baseParams[] = $this->app->user['id'];
        }
        if ($media === 'image') {
            $baseClauses[] = "i.mime LIKE 'image/%'";
        } elseif ($media === 'video') {
            $baseClauses[] = "i.mime LIKE 'video/%'";
        } elseif ($media === 'panorama') {
            $baseClauses[] = 'i.is_panorama = 1';
        }

        $baseWhere = implode(' AND ', $baseClauses);
        $clauses = $baseClauses;
        $params = $baseParams;
        if ($monthStart !== null && $monthEnd !== null) {
            $clauses[] = 'COALESCE(i.captured_at, i.created_at) >= ? AND COALESCE(i.captured_at, i.created_at) < ?';
            $params[] = $monthStart;
            $params[] = $monthEnd;
        }
        $where = implode(' AND ', $clauses);

        $transaction = !$this->app->db->inTransaction();
        if ($transaction) {
            $this->app->db->beginTransaction();
        }
        try {
            $monthStmt = $this->app->db->prepare(
                'SELECT substr(COALESCE(i.captured_at, i.created_at), 1, 7) AS month, COUNT(*) AS count '
                . 'FROM images i WHERE ' . $baseWhere
                . ' GROUP BY month ORDER BY month DESC LIMIT 240'
            );
            $monthStmt->execute($baseParams);
            $months = array_map(static fn (array $r): array => [
                'month' => (string) $r['month'],
                'count' => (int) $r['count'],
            ], $monthStmt->fetchAll(PDO::FETCH_ASSOC));
            $monthStmt->closeCursor();

            $countStmt = $this->app->db->prepare('SELECT COUNT(*) FROM images i WHERE ' . $where);
            $countStmt->execute($params);
            $total = (int) $countStmt->fetchColumn();
            $countStmt->closeCursor();

            $idStmt = $this->app->db->prepare(
                'SELECT i.id FROM images i WHERE ' . $where
                . ' ORDER BY COALESCE(i.captured_at, i.created_at) DESC, i.id DESC'
                . ' LIMIT ' . $perPage . ' OFFSET ' . $offset
            );
            $idStmt->execute($params);
            $ids = $idStmt->fetchAll(PDO::FETCH_COLUMN);
            $idStmt->closeCursor();

            $rows = [];
            if ($ids !== []) {
                $marks = implode(',', array_fill(0, count($ids), '?'));
                $rowStmt = $this->app->db->prepare("SELECT * FROM images WHERE id IN ($marks)");
                $rowStmt->execute($ids);
                foreach ($rowStmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
                    $rows[$row['id']] = $row;
                }
                $rowStmt->closeCursor();
            }

            ContentMetadata::prime($this->app, array_values($rows));
            $items = [];
            foreach ($ids as $id) {
                $row = $rows[$id] ?? null;
                if ($row === null || !$this->app->imageVisible($row, $discovery)) {
                    continue;
                }
                $view = $this->app->imageView($row);
                $timelineAt = ($view['captured_at'] ?? null) ?: (string) $row['created_at'];
                $view['timeline_at'] = $timelineAt;
                $view['timeline_month'] = substr($timelineAt, 0, 7);
                $items[] = $view;
            }

            if ($transaction) {
                $this->app->db->commit();
            }
        } catch (\Throwable $error) {
            if ($transaction && $this->app->db->inTransaction()) {
                $this->app->db->rollBack();
            }
            throw $error;
        }

        $this->app->json([
            'items' => $items,
            'months' => $months,
            'total' => $total,
            'page' => $page,
            'per_page' => $perPage,
            'pages' => max(1, (int) ceil($total / $perPage)),
            'scope' => $mine ? 'mine' : 'public',
            'media' => $media,
            'month' => $month !== '' ? $month : null,
        ]);
    }
}
