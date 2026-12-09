<?php
declare(strict_types=1);

// Public presentation defaults. Override site-specific values via gitignored config/local.php or env vars.
return [
    'name' => 'PageNest Gallery',
    'private' => true,
    'home_mode' => 'landing',
    'home_title' => '上传并分享您的图片',
    'home_description' => '拖放或粘贴图片即可开始上传，获取直链、Markdown、BBCode 和 HTML 嵌入代码。',
    'home_cta' => '开始上传',
    'auth_background' => '',
];
