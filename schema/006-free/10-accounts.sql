ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1 CHECK(email_verified IN (0,1));
CREATE TABLE account_tokens (
 token_hash TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 purpose TEXT NOT NULL CHECK(purpose IN ('password-reset','email-verify','email-change')),
 email TEXT NOT NULL, original_email TEXT NOT NULL,
 session_version INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE INDEX account_tokens_user ON account_tokens(user_id,purpose);
CREATE INDEX account_tokens_expiry ON account_tokens(expires_at);
CREATE TABLE account_mail_outbox (
 id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE REFERENCES account_tokens(token_hash) ON DELETE CASCADE,
 ciphertext TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt_at TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX account_mail_outbox_due ON account_mail_outbox(next_attempt_at);
CREATE TABLE username_aliases (
 username TEXT PRIMARY KEY COLLATE NOCASE,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL
);
CREATE INDEX username_aliases_user ON username_aliases(user_id);
CREATE TRIGGER users_reserved_username_insert BEFORE INSERT ON users
WHEN EXISTS(SELECT 1 FROM username_aliases a WHERE a.username=NEW.username AND a.user_id<>NEW.id)
BEGIN SELECT RAISE(ABORT,'Reserved username'); END;
CREATE TRIGGER users_reserved_username_update BEFORE UPDATE OF username ON users
WHEN EXISTS(SELECT 1 FROM username_aliases a WHERE a.username=NEW.username AND a.user_id<>NEW.id)
BEGIN SELECT RAISE(ABORT,'Reserved username'); END;
