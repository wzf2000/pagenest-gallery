CREATE TABLE album_tags (
 album_id TEXT NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
 tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
 PRIMARY KEY(album_id,tag_id)
);
CREATE INDEX album_tags_tag ON album_tags(tag_id,album_id);
CREATE TABLE user_tags (
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
 PRIMARY KEY(user_id,tag_id)
);
CREATE INDEX user_tags_tag ON user_tags(tag_id,user_id);
