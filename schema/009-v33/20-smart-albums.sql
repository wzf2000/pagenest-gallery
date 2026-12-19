-- Wave C (v3.3): Dynamic Smart Albums backed by validated SearchQuery definitions.
CREATE TABLE IF NOT EXISTS smart_albums (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    query_text TEXT NOT NULL,
    sort TEXT NOT NULL DEFAULT 'newest',
    visibility TEXT NOT NULL DEFAULT 'private' CHECK(visibility IN ('public','unlisted','private')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS smart_albums_owner ON smart_albums(user_id, updated_at DESC);
