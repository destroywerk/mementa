-- Only the memberships that exist when this migration runs earn a pilot grant.
CREATE TABLE pilot_access (account TEXT PRIMARY KEY);
--> statement-breakpoint
INSERT INTO pilot_access SELECT DISTINCT account FROM listeners;
--> statement-breakpoint
CREATE TABLE listener_billing (account TEXT PRIMARY KEY, account_token TEXT UNIQUE NOT NULL);
--> statement-breakpoint
CREATE TABLE store_subscriptions (
  original_id TEXT NOT NULL, environment TEXT NOT NULL CHECK(environment IN ('Production','Sandbox')),
  account TEXT NOT NULL REFERENCES listener_billing(account) ON DELETE CASCADE,
  verified_at INTEGER NOT NULL, valid_until INTEGER NOT NULL,
  PRIMARY KEY(environment,original_id)
);
--> statement-breakpoint
CREATE INDEX subscriptions_by_account ON store_subscriptions(account, environment);
--> statement-breakpoint
CREATE TABLE apple_delete_flows (
  state_hash TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL,
  delete_account TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX deletion_flow_expiry ON apple_delete_flows(expires);
--> statement-breakpoint
CREATE INDEX newest_family_recording ON memories(family, julianday(json_extract(metadata,'$.created')) DESC, id);
