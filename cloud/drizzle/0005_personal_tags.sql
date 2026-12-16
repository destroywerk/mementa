CREATE TABLE personal_tags (
    position INTEGER PRIMARY KEY,
    listener TEXT NOT NULL REFERENCES listeners(id) ON DELETE CASCADE,
    family TEXT NOT NULL,
    memory TEXT NOT NULL,
    tag_key TEXT NOT NULL,
    tag TEXT NOT NULL,
    UNIQUE(listener,family,memory,tag_key),
    FOREIGN KEY(family,memory) REFERENCES memories(family,id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX personal_tags_memory ON personal_tags(family,memory);
