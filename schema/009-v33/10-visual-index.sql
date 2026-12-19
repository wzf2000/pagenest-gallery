-- Wave C (v3.3): Visual perceptual hash, color palette, favorites, and manual album ordering.
ALTER TABLE images ADD COLUMN dhash TEXT;
ALTER TABLE images ADD COLUMN dhash_b0 INTEGER;
ALTER TABLE images ADD COLUMN dhash_b1 INTEGER;
ALTER TABLE images ADD COLUMN dhash_b2 INTEGER;
ALTER TABLE images ADD COLUMN dhash_b3 INTEGER;
ALTER TABLE images ADD COLUMN dominant_color TEXT;
ALTER TABLE images ADD COLUMN color_hue INTEGER;
ALTER TABLE images ADD COLUMN palette_json TEXT;
ALTER TABLE images ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0 CHECK(is_favorite IN (0,1));
ALTER TABLE images ADD COLUMN album_position INTEGER;
ALTER TABLE albums ADD COLUMN default_sort TEXT NOT NULL DEFAULT 'recent' CHECK(default_sort IN ('recent','oldest','captured','title','manual'));

CREATE INDEX IF NOT EXISTS images_dhash_b0 ON images(dhash_b0);
CREATE INDEX IF NOT EXISTS images_dhash_b1 ON images(dhash_b1);
CREATE INDEX IF NOT EXISTS images_dhash_b2 ON images(dhash_b2);
CREATE INDEX IF NOT EXISTS images_dhash_b3 ON images(dhash_b3);
CREATE INDEX IF NOT EXISTS images_color_hue ON images(color_hue);
CREATE INDEX IF NOT EXISTS images_user_favorite ON images(user_id, is_favorite, deleted_at, created_at DESC);
CREATE INDEX IF NOT EXISTS images_album_position ON images(album_id, album_position, created_at DESC);
