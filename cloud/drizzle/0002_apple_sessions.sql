CREATE TABLE apple_flows (
    state_hash TEXT PRIMARY KEY,
    browser_hash TEXT NOT NULL,
    nonce TEXT NOT NULL,
    expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX apple_flow_expiry ON apple_flows(expires);
--> statement-breakpoint
CREATE TABLE apple_sessions (
    token_hash TEXT PRIMARY KEY,
    account TEXT NOT NULL,
    name TEXT NOT NULL,
    expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX apple_session_expiry ON apple_sessions(expires);
