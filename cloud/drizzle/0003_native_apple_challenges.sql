CREATE TABLE apple_native_challenges (
    challenge_hash TEXT PRIMARY KEY,
    nonce TEXT NOT NULL,
    expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX apple_native_challenge_expiry ON apple_native_challenges(expires);
