<?php
declare(strict_types=1);

// Disable a module here or via APP_FEATURES='{"guest_uploads":false}'.
return [
    'oembed' => true,
    'accounts' => true,
    'uploads' => true,
    'remote_uploads' => true,
    'video_uploads' => true,
    'chunked_uploads' => true,
    'guest_uploads' => true,
    'albums' => true,
    'search' => true,
    'api_keys' => true,
    'api_v1' => true,
    'github_login' => true,
    'two_factor' => true,
    'profile_media' => true,
    'tags' => true,
    'categories' => true,
    'management' => true,
    'moderation' => true,
    'watermarks' => true,
    'upload_limits' => true,
    'ip_bans' => true,
    'custom_pages' => true,
    // v3.0.0 feature switches
    'trash' => true,
    'zip_export' => true,
    'timeline' => true,
    'share_links' => true,
    'webhooks' => true,
    'ai_tagging' => false,
    'heic_server_transcode' => false,
    // v3.3.0 feature switches
    'smart_albums' => true,
    // v3.5.0 feature switches
    'embed_widgets' => true,
    // v3.6.0 feature switches
    'photo_map' => true,
    // v3.7.0 feature switches
    'rss_feeds' => true,
    // v3.9.0 feature switches (Wave I)
    'client_proofing' => true,
    'drop_links' => true,
    // v3.2.0 feature switches (Wave M)
    'invite_codes' => true,
    'passkeys' => true,
    'oidc_login' => false,
];
