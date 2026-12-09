CREATE TABLE legacy_guest_uploads (
 image_id TEXT PRIMARY KEY REFERENCES images(id) ON DELETE CASCADE,
 guest_key_hash TEXT NOT NULL,
 created_at TEXT NOT NULL
);
CREATE INDEX legacy_guest_uploads_key ON legacy_guest_uploads(guest_key_hash,created_at,image_id);
