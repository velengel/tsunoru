-- Fresh isolated D1 only. Fail on existing tables. This is not a migration.
CREATE TABLE events (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
    organizer_note TEXT CHECK(organizer_note IS NULL OR length(organizer_note) <= 500),
    time_zone TEXT NOT NULL CHECK(length(time_zone) BETWEEN 1 AND 64),
    organizer_capability_hash TEXT NOT NULL CHECK(length(organizer_capability_hash) = 64),
    creation_payload_hash TEXT NOT NULL CHECK(length(creation_payload_hash) = 64),
    owner_hash TEXT CHECK(owner_hash IS NULL OR length(owner_hash) = 64),
    created_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE candidates (
    event_id TEXT NOT NULL REFERENCES events(id),
    id TEXT NOT NULL,
    local_date TEXT NOT NULL CHECK(local_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    local_time TEXT NOT NULL CHECK(local_time GLOB '[0-9][0-9]:[0-9][0-9]'),
    PRIMARY KEY(event_id, id),
    UNIQUE(event_id, local_date, local_time)
);
CREATE TABLE responses (
    id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(16)))),
    event_id TEXT NOT NULL REFERENCES events(id),
    response_capability_hash TEXT NOT NULL UNIQUE CHECK(length(response_capability_hash) = 64),
    respondent_name TEXT NOT NULL CHECK(length(respondent_name) BETWEEN 1 AND 100),
    payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64),
    revoked_at INTEGER,
    UNIQUE(event_id, id)
);
CREATE TABLE answers (
    event_id TEXT NOT NULL,
    response_id TEXT NOT NULL,
    candidate_id TEXT NOT NULL,
    availability TEXT NOT NULL CHECK(availability IN ('available', 'maybe', 'unavailable')),
    PRIMARY KEY(response_id, candidate_id),
    FOREIGN KEY(event_id, response_id) REFERENCES responses(event_id, id),
    FOREIGN KEY(event_id, candidate_id) REFERENCES candidates(event_id, id)
);
CREATE TABLE rate_limits (
    source_hash TEXT NOT NULL,
    route TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    request_count INTEGER NOT NULL CHECK(request_count >= 1),
    PRIMARY KEY(source_hash, route, window_start)
);
CREATE TABLE organizer_sessions (
    session_hash TEXT PRIMARY KEY NOT NULL CHECK(length(session_hash) = 64),
    owner_hash TEXT NOT NULL CHECK(length(owner_hash) = 64),
    nonce_hash TEXT NOT NULL UNIQUE CHECK(length(nonce_hash) = 64),
    expires_at INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
);
CREATE TABLE deleted_event_links (
    id_hash TEXT PRIMARY KEY NOT NULL CHECK(length(id_hash) = 64 AND id_hash NOT GLOB '*[^0-9a-f]*')
) WITHOUT ROWID;
