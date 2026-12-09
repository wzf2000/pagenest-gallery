# Authentication module verification

`AuthModule` independently implements browser registration, username/email login, session logout, session discovery and owner-scoped API key lifecycle. Passwords use Argon2id when available; browser login/register/logout rotate the PHP session ID and CSRF token. API keys consist of 32 random bytes plus a public prefix, persist only as SHA-256 digests, and are displayed once when created.

All browser writes use the core CSRF guard. Bearer credentials are accepted for key lifecycle operations, while browser registration/login/logout deliberately reject bearer authentication to avoid replacing an unrelated browser session. `/api/session` remains available when accounts are disabled and returns `user: null` with a guest CSRF token. Account and key feature switches gate the relevant routes.

Registration is limited to 10 requests per direct client IP per hour. Login is limited to 50 requests per direct client IP per 15 minutes and 10 per normalized username/IP pair per 15 minutes. SQLite UPSERT atomically advances each bucket. Forwarded headers are not trusted by this prototype. Usernames accept 3–32 ASCII letters, digits, `_` and `-`; passwords need 12 Unicode characters with a 1024-byte maximum; email uses PHP email validation and a 254-byte maximum. Login accepts either username or the account email, with case-insensitive lookup.

These are implementation notes, not a runtime verification claim. Integration tests should cover session ID/CSRF rotation, case-insensitive username/email uniqueness, login errors and throttling, missing/wrong CSRF, disabled features, no secret fields in JSON, key creation/list/revocation, API-key owner isolation, and rejection of bearer credentials on browser session endpoints.
