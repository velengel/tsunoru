CREATE TABLE deleted_event_links (
    id_hash TEXT PRIMARY KEY NOT NULL CHECK(length(id_hash) = 64 AND id_hash NOT GLOB '*[^0-9a-f]*')
) WITHOUT ROWID;
