ALTER TABLE images ADD COLUMN source_sha256 TEXT;
ALTER TABLE images ADD COLUMN exif_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE images ADD COLUMN exif_mode TEXT NOT NULL DEFAULT 'preserve' CHECK(exif_mode IN ('preserve','remove'));
ALTER TABLE images ADD COLUMN is_panorama INTEGER NOT NULL DEFAULT 0 CHECK(is_panorama IN (0,1));
CREATE INDEX images_owner_source_hash ON images(user_id,source_sha256);
CREATE INDEX images_owner_hash ON images(user_id,sha256);
CREATE INDEX images_expiry ON images(expires_at,id) WHERE expires_at IS NOT NULL;
ALTER TABLE users ADD COLUMN sensitive_mode TEXT NOT NULL DEFAULT 'blur' CHECK(sensitive_mode IN ('blur','show','hide'));
ALTER TABLE users ADD COLUMN exif_preference TEXT NOT NULL DEFAULT 'preserve' CHECK(exif_preference IN ('preserve','remove'));
