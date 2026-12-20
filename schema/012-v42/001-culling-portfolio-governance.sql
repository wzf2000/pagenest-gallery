-- Wave L & Wave M (v3.2): Unified schema 12 migration.
-- Adds owner culling/licensing on images, featured & focal point on albums,
-- portfolio layout & social links on users, view/download caps on share_links,
-- and invite_codes + user_passkeys tables upfront so Wave M needs zero DDL.

ALTER TABLE images ADD COLUMN rating INTEGER NOT NULL DEFAULT 0 CHECK(rating BETWEEN 0 AND 5);
ALTER TABLE images ADD COLUMN cull_flag TEXT NOT NULL DEFAULT 'none' CHECK(cull_flag IN ('none','pick','reject'));
ALTER TABLE images ADD COLUMN license TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_images_owner_cull ON images(user_id, rating, cull_flag, deleted_at);

ALTER TABLE albums ADD COLUMN is_featured INTEGER NOT NULL DEFAULT 0 CHECK(is_featured IN (0,1));
ALTER TABLE albums ADD COLUMN cover_focal_x INTEGER NOT NULL DEFAULT 50 CHECK(cover_focal_x BETWEEN 0 AND 100);
ALTER TABLE albums ADD COLUMN cover_focal_y INTEGER NOT NULL DEFAULT 50 CHECK(cover_focal_y BETWEEN 0 AND 100);

ALTER TABLE users ADD COLUMN portfolio_layout TEXT NOT NULL DEFAULT 'justified' CHECK(portfolio_layout IN ('justified','grid','editorial'));
ALTER TABLE users ADD COLUMN social_links_json TEXT NOT NULL DEFAULT '[]';

ALTER TABLE share_links ADD COLUMN max_views INTEGER NOT NULL DEFAULT 0;
ALTER TABLE share_links ADD COLUMN max_downloads INTEGER NOT NULL DEFAULT 0;
ALTER TABLE share_links ADD COLUMN download_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS invite_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  code_prefix TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK(max_uses >= 1),
  uses_count INTEGER NOT NULL DEFAULT 0 CHECK(uses_count >= 0),
  default_quota_bytes INTEGER,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invite_codes_created ON invite_codes(created_at DESC);

CREATE TABLE IF NOT EXISTS user_passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id_b64 TEXT NOT NULL UNIQUE,
  public_key_pem TEXT NOT NULL,
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  transports_json TEXT NOT NULL DEFAULT '[]',
  name TEXT NOT NULL DEFAULT '',
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_passkeys_user ON user_passkeys(user_id, created_at DESC);
