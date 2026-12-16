CREATE TABLE listener_recordings (
    listener TEXT NOT NULL REFERENCES listeners(id) ON DELETE CASCADE,
    family TEXT NOT NULL,
    memory TEXT NOT NULL,
    seen INTEGER NOT NULL DEFAULT 0 CHECK(seen IN (0,1)),
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    PRIMARY KEY(listener,family,memory),
    FOREIGN KEY(family,memory) REFERENCES memories(family,id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX listener_recordings_memory ON listener_recordings(family,memory);
--> statement-breakpoint
CREATE TABLE deleted_recordings (
    family TEXT NOT NULL REFERENCES families(id) ON DELETE CASCADE,
    memory TEXT NOT NULL,
    PRIMARY KEY(family,memory)
);
