-- Existing staging schema only. Do not backfill ownership.
ALTER TABLE events ADD COLUMN owner_hash TEXT CHECK(owner_hash IS NULL OR length(owner_hash) = 64);
CREATE TABLE organizer_sessions (
    session_hash TEXT PRIMARY KEY NOT NULL CHECK(length(session_hash) = 64),
    owner_hash TEXT NOT NULL CHECK(length(owner_hash) = 64),
    nonce_hash TEXT NOT NULL UNIQUE CHECK(length(nonce_hash) = 64),
    expires_at INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
);
