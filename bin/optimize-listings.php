#!/usr/bin/env php
<?php
declare(strict_types=1);
require dirname(__DIR__).'/src/bootstrap.php';
umask(0077);
$options=getopt('', ['var:', 'execute']);
$directory=$options['var']??'';
try {
    if (!is_string($directory) || !str_starts_with($directory,'/') || is_link($directory)
        || !is_dir($directory) || realpath($directory)!==$directory || is_link($directory.'/gallery.sqlite')) throw new RuntimeException();
    $file=$directory.'/gallery.sqlite';
    if (!is_file($file) || (fileperms($file)&0077)!==0) throw new RuntimeException();
    $execute=array_key_exists('execute',$options);
    $db=new PDO($execute?'sqlite:'.$file:'sqlite:file:'.$file.'?mode=ro',null,null,[PDO::ATTR_ERRMODE=>PDO::ERRMODE_EXCEPTION]);
    $schemaVersion=(int)$db->query('PRAGMA user_version')->fetchColumn();
    if (!in_array($schemaVersion, [7, 8, 9, 10, 11, 12], true)) throw new RuntimeException();
    $db->exec('PRAGMA busy_timeout=5000');
    $before=$db->query("SELECT name FROM sqlite_master WHERE type='index'")->fetchAll(PDO::FETCH_COLUMN);
    $missing=array_values(array_diff(array_keys(Gallery\ListingIndexes::DEFINITIONS),$before));
    if ($execute && $missing!==[]) {
        $db->beginTransaction();
        try { Gallery\ListingIndexes::ensure($db); $db->commit(); }
        catch(Throwable $e){if($db->inTransaction())$db->rollBack();throw $e;}
    }
    echo json_encode(['ok'=>true,'mode'=>$execute?'execute':'dry-run','indexes_missing_before'=>count($missing),
        'indexes_created'=>$execute?count($missing):0,'schema_version'=>$schemaVersion,'application_rows_modified'=>false,
        'cloud_requests'=>false],JSON_THROW_ON_ERROR)."\n";
} catch(Throwable) {echo "{\"ok\":false,\"error\":\"Listing optimizer validation failed\"}\n";exit(1);}
