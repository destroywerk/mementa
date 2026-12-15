CREATE TABLE families (id TEXT PRIMARY KEY, device_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE codes (code_hash TEXT PRIMARY KEY, family TEXT NOT NULL UNIQUE REFERENCES families(id), expires INTEGER NOT NULL);
--> statement-breakpoint
CREATE TABLE listeners (id TEXT PRIMARY KEY, family TEXT NOT NULL REFERENCES families(id), account TEXT NOT NULL, name TEXT NOT NULL, UNIQUE(family, account));
--> statement-breakpoint
CREATE INDEX listener_accounts ON listeners(account);
--> statement-breakpoint
CREATE TABLE memories (family TEXT NOT NULL REFERENCES families(id), id TEXT NOT NULL, metadata TEXT NOT NULL, fingerprint TEXT NOT NULL, object_key TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(family,id));
--> statement-breakpoint
CREATE TABLE versions (family TEXT NOT NULL, memory TEXT NOT NULL, fingerprint TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL, language TEXT, text TEXT, title TEXT, PRIMARY KEY(family,memory,fingerprint,target));
--> statement-breakpoint
CREATE TABLE limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);
--> statement-breakpoint
CREATE INDEX limit_expiry ON limits(expires);
