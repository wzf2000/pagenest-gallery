-- Wave F (v3.6): Privacy-first opt-in GPS coordinates and user location preference.
ALTER TABLE images ADD COLUMN gps_lat REAL;
ALTER TABLE images ADD COLUMN gps_lng REAL;
ALTER TABLE users ADD COLUMN store_location INTEGER NOT NULL DEFAULT 0 CHECK(store_location IN (0,1));

CREATE INDEX IF NOT EXISTS images_user_gps ON images(user_id, deleted_at, gps_lat, gps_lng);
