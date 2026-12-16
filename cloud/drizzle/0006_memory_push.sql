CREATE TABLE push_devices (
    installation TEXT PRIMARY KEY,
    session_hash TEXT NOT NULL REFERENCES apple_sessions(token_hash) ON DELETE CASCADE,
    environment TEXT NOT NULL CHECK(environment IN ('sandbox','production')),
    token TEXT NOT NULL,
    registered_ms INTEGER NOT NULL,
    UNIQUE(environment,token)
);
--> statement-breakpoint
CREATE INDEX push_devices_session ON push_devices(session_hash);
--> statement-breakpoint
CREATE TABLE memory_push_jobs (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    listener TEXT NOT NULL REFERENCES listeners(id) ON DELETE CASCADE,
    installation TEXT NOT NULL REFERENCES push_devices(installation) ON DELETE CASCADE,
    family TEXT NOT NULL,
    memory TEXT NOT NULL,
    created INTEGER NOT NULL DEFAULT (unixepoch()),
    due INTEGER NOT NULL DEFAULT (unixepoch()),
    attempts INTEGER NOT NULL DEFAULT 0,
    lease TEXT,
    FOREIGN KEY(family,memory) REFERENCES memories(family,id) ON DELETE CASCADE,
    UNIQUE(installation,family,memory)
);
--> statement-breakpoint
CREATE INDEX memory_push_due ON memory_push_jobs(due);
--> statement-breakpoint
CREATE INDEX memory_push_listener ON memory_push_jobs(listener);
--> statement-breakpoint
CREATE INDEX memory_push_recording ON memory_push_jobs(family,memory);
--> statement-breakpoint
CREATE INDEX apple_sessions_account ON apple_sessions(account);
--> statement-breakpoint
CREATE TRIGGER queue_first_memory_push AFTER INSERT ON memories
BEGIN
    INSERT INTO memory_push_jobs(listener,installation,family,memory)
    SELECT l.id,d.installation,NEW.family,NEW.id FROM listeners l
    JOIN apple_sessions s ON s.account=l.account AND s.expires>unixepoch()
    JOIN push_devices d ON d.session_hash=s.token_hash
    WHERE l.family=NEW.family;
END;
--> statement-breakpoint
CREATE INDEX memory_push_expiry ON memory_push_jobs(created);
--> statement-breakpoint
CREATE TRIGGER validate_push_device BEFORE INSERT ON push_devices
BEGIN
    SELECT RAISE(ABORT,'push session expired') WHERE NOT EXISTS
        (SELECT 1 FROM apple_sessions WHERE token_hash=NEW.session_hash AND expires>unixepoch());
    SELECT RAISE(ABORT,'push installation in use') WHERE EXISTS
        (SELECT 1 FROM push_devices WHERE installation=NEW.installation AND session_hash<>NEW.session_hash);
    SELECT RAISE(ABORT,'push device limit') WHERE NOT EXISTS
        (SELECT 1 FROM push_devices WHERE installation=NEW.installation AND session_hash=NEW.session_hash)
        AND (SELECT COUNT(*) FROM push_devices d JOIN apple_sessions s ON d.session_hash=s.token_hash
            WHERE s.account=(SELECT account FROM apple_sessions WHERE token_hash=NEW.session_hash))>=16;
END;
