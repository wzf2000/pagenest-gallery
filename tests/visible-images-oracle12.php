<?php
declare(strict_types=1);

/** Synthetic policy oracle: compare the ordinary row ACL with the SQL mirror. */
require dirname(__DIR__) . '/src/bootstrap.php';

use Gallery\AlbumAccess;
use Gallery\App;
use Gallery\Database;
use Gallery\VisibleImages;

umask(0077);
// This harness deliberately skips App construction and integrations. No actual
// credential loader, login, HTTP endpoint, cloud client or media file is used.
foreach (array_keys(getenv()) as $name) {
    if (str_starts_with($name, 'APP_')) putenv($name);
}
$scratch = sys_get_temp_dir() . '/gallery-acl-oracle12-' . bin2hex(random_bytes(8));
if (!mkdir($scratch, 0700)) throw new RuntimeException('ORACLE_TEMP_UNAVAILABLE');
$reportPath = $argv[1] ?? '/tmp/evidence/validation/ux12/acl-oracle-report.json';
$checks = 0;
$contexts = 0;
$libraryQueries = 0;
$imageCases = [];
$db = null;
$report = ['format'=>'gallery-visible-sql-oracle-v1', 'ok'=>false,
    'synthetic_only'=>true, 'production_data_or_credentials_read'=>false,
    'http_requests'=>0, 'cloud_requests'=>0];

function requireCheck(bool $valid, string $code): void {
    global $checks;
    $checks++;
    if (!$valid) throw new RuntimeException($code);
}
function ident(int $number): string { return str_pad(dechex($number), 20, '0', STR_PAD_LEFT); }
function removeTree(string $directory): void {
    if (!is_dir($directory) || is_link($directory)) return;
    foreach (new DirectoryIterator($directory) as $entry) {
        if ($entry->isDot()) continue;
        if ($entry->isDir() && !$entry->isLink()) removeTree($entry->getPathname());
        else unlink($entry->getPathname());
    }
    rmdir($directory);
}

try {
    $db = Database::open($scratch);
    $db->exec('PRAGMA foreign_keys=OFF');
    $now = '2025-01-01T00:00:00Z';
    $owners = ['owner'=>ident(1), 'other'=>ident(2), 'admin'=>ident(3),
        'blocked'=>ident(4), 'disabled_admin'=>ident(5), 'private_profile'=>ident(6)];
    $insertUser = $db->prepare('INSERT INTO users(id,username,email,password_hash,created_at,role,status,content_blocked,profile_private,email_verified) VALUES(?,?,?,?,?,?,?,?,?,1)');
    foreach ($owners as $kind=>$id) {
        $insertUser->execute([$id, 'oracle_' . $kind, 'oracle_' . $kind . '@example.invalid',
            'synthetic-unused-password-hash', $now,
            str_contains($kind, 'admin') ? 'admin' : 'user',
            $kind === 'disabled_admin' ? 'disabled' : 'active',
            $kind === 'blocked' ? 1 : 0, $kind === 'private_profile' ? 1 : 0]);
    }
    $insertAlbum = $db->prepare('INSERT INTO albums(id,user_id,title,description,visibility,created_at,updated_at,parent_id,password_hash,access_version) VALUES(?,?,?,\'\',?,?,?,?,?,0)');
    $albums = [];
    $albumNumber = 100;
    $addAlbum = function (string $label, string $visibility='public', ?string $parent=null,
        ?string $password=null, ?string $owner=null) use (&$albums,&$albumNumber,$insertAlbum,$owners,$now): string {
        $id=ident($albumNumber++);
        $insertAlbum->execute([$id,$owner ?? $owners['owner'],$label,$visibility,$now,$now,$parent,$password]);
        $albums[$label]=$id;
        return $id;
    };
    $addAlbum('public');
    $addAlbum('private','private');
    $addAlbum('unlisted','unlisted');
    $password=$addAlbum('password','public',null,'synthetic-password-proof');
    $addAlbum('under_private','public',$albums['private']);
    $addAlbum('under_unlisted','public',$albums['unlisted']);
    $addAlbum('under_password','public',$password);
    $addAlbum('private_under_password','private',$password);
    $blocked=$addAlbum('blocked_owner','public',null,null,$owners['blocked']);
    $addAlbum('under_blocked_owner','public',$blocked);
    $addAlbum('other_owner','public',null,null,$owners['other']);
    $addAlbum('broken_parent','public',ident(99999));
    $cycleA=$addAlbum('cycle_a');
    $cycleB=$addAlbum('cycle_b','public',$cycleA);
    $db->prepare('UPDATE albums SET parent_id=? WHERE id=?')->execute([$cycleB,$cycleA]);
    $previous=null;
    for ($depth=1;$depth<=9;$depth++) $previous=$addAlbum('depth_' . $depth,'public',$previous);
    $addAlbum('private_profile_owner','public',null,null,$owners['private_profile']);

    $columns=['id','user_id','album_id','title','description','filename','mime','extension',
        'width','height','size','sha256','visibility','original_path','thumb_path','medium_path',
        'created_at','updated_at','moderation_status','expires_at','sensitive'];
    $insertImage=$db->prepare('INSERT INTO images(' . implode(',',$columns) . ') VALUES(' . implode(',',array_fill(0,count($columns),'?')) . ')');
    $imageNumber=1000;
    $addImage=function (string $label,?string $album=null,string $visibility='public',
        string $moderation='approved',?string $owner=null,?string $expires=null,int $sensitive=0)
        use (&$imageCases,&$imageNumber,$insertImage,$owners,$now): string {
        $id=ident($imageNumber++);
        $insertImage->execute([$id,$owner ?? $owners['owner'],$album,$label,'', 'oracle.png',
            'image/png','png',32,24,100+($imageNumber%17)*103,str_repeat('a',64),$visibility,
            $id . '.png',$id . '.th.png',$id . '.md.png',$now,$now,$moderation,$expires,$sensitive]);
        $imageCases[$id]=$label;
        return $id;
    };
    foreach ($albums as $label=>$id) {
        foreach (['public','unlisted','private'] as $visibility) {
            $addImage('album_' . $label . '_' . $visibility,$id,$visibility);
        }
    }
    foreach (['public','unlisted','private'] as $visibility) {
        foreach (['approved','pending','rejected'] as $moderation) {
            foreach (['owner','other','blocked','private_profile'] as $owner) {
                $addImage('direct_' . $visibility . '_' . $moderation . '_' . $owner,null,$visibility,$moderation,$owners[$owner]);
            }
        }
    }
    $expiryCases=[
        'future'=>gmdate('Y-m-d\TH:i:s\Z',time()+3600),
        'past'=>gmdate('Y-m-d\TH:i:s\Z',time()-3600),
        'current'=>gmdate('Y-m-d\TH:i:s\Z'),
        'invalid_day'=>'2030-02-30T00:00:00Z',
        'invalid_hour'=>'2030-01-01T25:00:00Z',
        'offset'=>'2030-01-01T00:00:00+00:00',
        'missing_z'=>'2030-01-01T00:00:00',
        'microseconds'=>'2030-01-01T00:00:00.123456Z',
        'too_many_microseconds'=>'2030-01-01T00:00:00.1234567Z',
        'empty'=>'',
    ];
    foreach ($expiryCases as $label=>$expires) {
        $addImage('expiry_' . $label,null,'public','approved',null,$expires);
        $addImage('nested_expiry_' . $label,$albums['public'],'public','approved',null,$expires);
    }
    foreach (['owner','other','blocked','private_profile'] as $owner) {
        $addImage('sensitive_' . $owner,null,'public','approved',$owners[$owner],null,1);
        $addImage('sensitive_private_' . $owner,$albums['public'],'private','pending',$owners[$owner],null,1);
    }
    $unknown=$addImage('missing_image_owner',null,'public','approved',ident(99998));
    $guest=$addImage('guest_image');
    $emptyOwner=$addImage('empty_image_owner');
    $emptyAlbum=$addImage('empty_album_reference');
    $trashedPublic=$addImage('trashed_public_owner');
    $db->prepare('UPDATE images SET user_id=NULL WHERE id=?')->execute([$guest]);
    $db->prepare('UPDATE images SET user_id=\'\' WHERE id=?')->execute([$emptyOwner]);
    $db->prepare('UPDATE images SET album_id=\'\' WHERE id=?')->execute([$emptyAlbum]);
    $db->prepare('UPDATE images SET deleted_at=?,deleted_by=?,purge_after=? WHERE id=?')->execute([$now,$owners['owner'],$now,$trashedPublic]);
    $addImage('missing_album_reference',ident(99997));
    $images=$db->query('SELECT * FROM images ORDER BY id')->fetchAll();
    $updatePreference=$db->prepare('UPDATE users SET sensitive_mode=? WHERE id=?');
    $userQuery=$db->prepare('SELECT * FROM users WHERE id=?');
    $bumpAccess=$db->prepare('UPDATE albums SET access_version=access_version+1 WHERE id=?');

    foreach (['guest',...array_keys($owners)] as $context) {
        foreach (['blur','show','hide'] as $sensitiveMode) {
            foreach ([true,false] as $management) {
                foreach (['locked','unlocked','stale_unlock'] as $unlockMode) {
                    // Every context is a separate App object, matching an HTTP
                    // request and preventing per-request memoization leakage.
                    $app=(new ReflectionClass(App::class))->newInstanceWithoutConstructor();
                    $app->db=$db;
                    $app->config=['var_dir'=>$scratch,'storage_dir'=>$scratch . '/media','base_url'=>'http://example.invalid'];
                    $app->features=['accounts'=>true,'management'=>$management];
                    $app->user=null;
                    $_SESSION=[];
                    if ($context!=='guest') {
                        $updatePreference->execute([$sensitiveMode,$owners[$context]]);
                        $userQuery->execute([$owners[$context]]);
                        $app->user=$userQuery->fetch();
                    }
                    if ($unlockMode!=='locked') {
                        $access=new AlbumAccess($app);
                        foreach ($db->query('SELECT * FROM albums WHERE password_hash IS NOT NULL')->fetchAll() as $album) {
                            $access->unlock($album);
                            if ($unlockMode==='stale_unlock') $bumpAccess->execute([$album['id']]);
                        }
                    }
                    $oracle=[];
                    foreach ([false,true] as $discovery) {
                        $contexts++;
                        $expected=[];
                        foreach ($images as $row) if ($app->imageVisible($row,$discovery)) $expected[]=$row['id'];
                        [$sql,$params]=(new VisibleImages($app))->predicate('i',$discovery);
                        $query=$db->prepare('SELECT i.id FROM images i WHERE ' . $sql . ' ORDER BY i.id');
                        $query->execute($params);$actual=$query->fetchAll(PDO::FETCH_COLUMN);$query->closeCursor();
                        sort($expected);sort($actual);
                        if ($expected!==$actual) {
                            $difference=array_values(array_unique(array_merge(array_diff($expected,$actual),array_diff($actual,$expected))));
                            $label=$imageCases[$difference[0]] ?? 'unknown_case';
                            throw new RuntimeException('ACL_ORACLE_MISMATCH_' . $context . '_' . $sensitiveMode . '_' . (int)$management . '_' . $unlockMode . '_' . (int)$discovery . '_' . $label);
                        }
                        requireCheck(true,'ACL_ORACLE_MISMATCH');
                        requireCheck(!in_array($unknown,$actual,true),'MISSING_OWNER_VISIBLE');
                        $oracle[(int)$discovery]=$expected;
                    }
                    // /api/library reuses one per-request visibility helper:
                    // public discovery COUNT, then the signed-in owner's
                    // non-discovery COUNT/SUM, without enumerating full rows.
                    $library=new VisibleImages($app);
                    [$sql,$params]=$library->predicate('i',true);
                    $query=$db->prepare('SELECT COUNT(*) FROM images i WHERE ' . $sql);
                    $query->execute($params);$publicCount=(int)$query->fetchColumn();$query->closeCursor();
                    $libraryQueries++;
                    requireCheck($publicCount===count($oracle[1]),'LIBRARY_PUBLIC_COUNT_MISMATCH');
                    if ($app->user!==null) {
                        $mineCount=0;$mineBytes=0;$allowed=array_fill_keys($oracle[0],true);
                        foreach ($images as $row) {
                            if ($row['user_id']===$app->user['id'] && isset($allowed[$row['id']])) {
                                $mineCount++;$mineBytes+=(int)$row['size'];
                            }
                        }
                        [$sql,$params]=$library->predicate('i',false);
                        $query=$db->prepare('SELECT COUNT(*) AS images,COALESCE(SUM(i.size),0) AS bytes FROM images i WHERE i.user_id=? AND (' . $sql . ')');
                        $query->execute([$app->user['id'],...$params]);$mine=$query->fetch();$query->closeCursor();
                        $libraryQueries++;
                        requireCheck((int)$mine['images']===$mineCount,'LIBRARY_MINE_COUNT_MISMATCH');
                        requireCheck((int)$mine['bytes']===$mineBytes,'LIBRARY_MINE_BYTES_MISMATCH');
                    }
                    unset($app);
                }
            }
        }
    }
    requireCheck(count($images)>=120,'INSUFFICIENT_SYNTHETIC_CASES');
    requireCheck($db->query('PRAGMA integrity_check')->fetchColumn()==='ok','DATABASE_INTEGRITY');
    $report+=['context_count'=>$contexts,'synthetic_image_cases'=>count($images),'synthetic_albums'=>count($albums),
        'comparisons'=>$checks,'row_acl_matches_sql'=>true,'management_feature_on_and_off'=>true,
        'password_unlock_and_revocation'=>true,'private_unlisted_and_nested_ancestors'=>true,
        'broken_cycles_and_depth_limit'=>true,'sensitive_preferences_and_owner_blocks'=>true,
        'strict_expiry_edge_cases'=>true,'database_integrity'=>true,
        'library_public_count_matches_row_acl'=>true,'library_mine_count_and_bytes_match_row_acl'=>true,
        'library_queries'=>$libraryQueries,'library_request_local_helper_reused'=>true];
    $report['ok']=true;
} catch (Throwable $error) {
    $report['error_code']=$error instanceof RuntimeException ? $error->getMessage() : get_class($error);
    $report['contexts_completed']=$contexts;
} finally {
    unset($app,$query,$insertUser,$insertAlbum,$insertImage,$updatePreference,$userQuery,$bumpAccess);
    $db=null;
    removeTree($scratch);
    $report['temporary_database_removed']=!is_dir($scratch);
}
$parent=dirname($reportPath);
if (!is_dir($parent)) mkdir($parent,0700,true);
if (file_exists($reportPath)) throw new RuntimeException('ORACLE_REPORT_ALREADY_EXISTS');
file_put_contents($reportPath,json_encode($report,JSON_PRETTY_PRINT|JSON_UNESCAPED_SLASHES|JSON_THROW_ON_ERROR) . "\n");
chmod($reportPath,0600);
echo json_encode($report,JSON_UNESCAPED_SLASHES|JSON_THROW_ON_ERROR) . "\n";
exit($report['ok'] ? 0 : 1);
