<?php
declare(strict_types=1);

// Copy to config/local.php (gitignored) to customize site branding without modifying tracked files.
// Environment variables APP_SITE_NAME, APP_SITE_PRIVATE, and APP_HOME_MODE take precedence over this file.
return [
    'name' => 'My Gallery',
    'private' => true,
    'home_mode' => 'split',
    'home_title' => '上传并分享您的图片',
    'home_description' => '拖放或粘贴图片即可开始上传，获取直链、Markdown、BBCode 和 HTML 嵌入代码。',
    'home_cta' => '开始上传',
    // Optional custom login/hero background placed under public/assets/ (not tracked in Git).
    'auth_background' => '',
];
