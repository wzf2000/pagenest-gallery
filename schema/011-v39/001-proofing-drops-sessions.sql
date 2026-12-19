-- Wave I (v3.9) & Wave J (v4.0): Unified schema 11 migration.
-- Adds client proofing & per-share watermark columns on share_links, plus
-- share_proofing_picks, drop_links, share_daily_stats, and user_sessions.

ALTER TABLE share_links ADD COLUMN allow_proofing INTEGER NOT NULL DEFAULT 0 CHECK(allow_proofing IN (0,1));
ALTER TABLE share_links ADD COLUMN proofing_max_picks INTEGER NOT NULL DEFAULT 0;
ALTER TABLE share_links ADD COLUMN watermark_mode TEXT NOT NULL DEFAULT 'none' CHECK(watermark_mode IN ('none','corner','tiled'));
ALTER TABLE share_links ADD COLUMN watermark_text TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS share_proofing_picks (
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL REFERENCES share_links(id) ON DELETE CASCADE,
  image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
  client_key TEXT NOT NULL,
  client_label TEXT NOT NULL DEFAULT '',
  picked INTEGER NOT NULL DEFAULT 0 CHECK(picked IN (0,1)),
  rating INTEGER NOT NULL DEFAULT 0 CHECK(rating BETWEEN 0 AND 5),
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(share_id, image_id, client_key)
);
CREATE INDEX IF NOT EXISTS idx_share_proofing_share ON share_proofing_picks(share_id, picked, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_share_proofing_image ON share_proofing_picks(share_id, image_id);

CREATE TABLE IF NOT EXISTS drop_links (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_ciphertext TEXT NOT NULL,
  album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  password_hash TEXT,
  expires_at TEXT,
  max_files INTEGER NOT NULL DEFAULT 100,
  max_bytes_total INTEGER NOT NULL DEFAULT 536870912,
  uploaded_files INTEGER NOT NULL DEFAULT 0,
  uploaded_bytes INTEGER NOT NULL DEFAULT 0,
  require_moderation INTEGER NOT NULL DEFAULT 1 CHECK(require_moderation IN (0,1)),
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drop_links_owner ON drop_links(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_drop_links_album ON drop_links(album_id);

CREATE TABLE IF NOT EXISTS share_daily_stats (
  share_id TEXT NOT NULL REFERENCES share_links(id) ON DELETE CASCADE,
  day_utc TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(share_id, day_utc)
);

CREATE TABLE IF NOT EXISTS user_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL UNIQUE,
  ip_address TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, revoked_at, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);
