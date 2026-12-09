<?php
declare(strict_types=1);

namespace Gallery;

/** Resource management roles are loaded from the database, never from request data. */
final class Roles
{
    public static function current(App $app): string
    {
        if ($app->user === null) {
            return 'guest';
        }
        $query = $app->db->prepare('SELECT role, status FROM users WHERE id = ?');
        $query->execute([$app->user['id']]);
        $row = $query->fetch();
        return $row && $row['status'] === 'active' ? $row['role'] : 'guest';
    }

    public static function requireManager(App $app): array
    {
        $app->requireFeature('management');
        $user = $app->requireUser();
        if (!in_array(self::current($app), ['admin', 'manager'], true)) {
            throw new HttpError(403, '需要内容管理权限');
        }
        return $user;
    }

    public static function requireAdmin(App $app): array
    {
        $user = self::requireManager($app);
        if (self::current($app) !== 'admin') {
            throw new HttpError(403, '需要管理员权限');
        }
        return $user;
    }
}
