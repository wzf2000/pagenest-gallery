#!/usr/bin/env php
<?php
declare(strict_types=1);
require dirname(__DIR__).'/src/bootstrap.php';
$options=getopt('',['execute','limit:','help']);
if (isset($options['help'])) {echo "Bounded private SMTP outbox delivery.\nAPP_VAR_DIR/APP_MAIL_AUTH_FILE use the application's protected configuration.\nDefault is a plan; --execute --limit=20 sends queued mail. No recipients, links or credentials are printed.\n";exit(0);}
try {
    $limit=$options['limit']??'20';if (!is_string($limit)||!preg_match('/^[0-9]{1,3}$/D',$limit)||(int)$limit<1||(int)$limit>100) throw new RuntimeException();
    $var=getenv('APP_VAR_DIR')?:dirname(__DIR__).'/var';
    if (!str_starts_with($var,'/')||!is_file($var.'/gallery.sqlite')||is_link($var.'/gallery.sqlite')) throw new RuntimeException();
    if (!isset($options['execute'])) {
        $db=new PDO('sqlite:file:'.str_replace('%2F','/',rawurlencode($var.'/gallery.sqlite')).'?mode=ro',null,null,[PDO::ATTR_ERRMODE=>PDO::ERRMODE_EXCEPTION]);
        $count=(int)$db->query('SELECT COUNT(*) FROM account_mail_outbox')->fetchColumn();
        echo json_encode(['ok'=>true,'mode'=>'dry-run','pending'=>$count,'messages_sent'=>0,'writes_performed'=>false]).PHP_EOL;exit(0);
    }
    if (!getenv('APP_SECRET_KEY')&&!is_file($var.'/secret.key')) throw new RuntimeException();
    $config=Gallery\Config::load();$db=Gallery\Database::open($config['var_dir']);
    $report=(new Gallery\MailQueue($db,$config))->deliver((int)$limit);
    echo json_encode($report+['mode'=>'execute','writes_performed'=>true]).PHP_EOL;exit($report['ok']?0:1);
} catch (Throwable) {fwrite(STDERR,"Mail delivery failed; inspect protected configuration and application state.\n");exit(2);}
