CREATE TABLE retained_media_assets (
 image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('frame','source')),
 object_key TEXT NOT NULL,
 mime TEXT NOT NULL,
 size INTEGER NOT NULL CHECK(size > 0),
 sha256 TEXT NOT NULL,
 storage_profile TEXT NOT NULL DEFAULT 'local',
 fingerprint TEXT NOT NULL DEFAULT '',
 state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN ('planned','ready')),
 PRIMARY KEY(image_id,kind)
);
CREATE INDEX retained_media_profile ON retained_media_assets(storage_profile,image_id);
ALTER TABLE storage_cleanup ADD COLUMN asset_kind TEXT NOT NULL DEFAULT 'media'
 CHECK(asset_kind IN ('media','frame','source'));
