ALTER TABLE images ADD COLUMN captured_at TEXT;
CREATE INDEX IF NOT EXISTS images_owner_timeline ON images(user_id, COALESCE(captured_at, created_at) DESC, id) WHERE deleted_at IS NULL;

ALTER TABLE images ADD COLUMN ai_caption TEXT NOT NULL DEFAULT '';
ALTER TABLE images ADD COLUMN ocr_text TEXT NOT NULL DEFAULT '';

CREATE VIRTUAL TABLE IF NOT EXISTS images_fts USING fts5(
  image_id UNINDEXED,
  title,
  description,
  filename,
  tags_text,
  ai_caption,
  ocr_text,
  tokenize = 'trigram'
);
