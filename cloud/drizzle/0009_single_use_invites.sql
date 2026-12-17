-- Old invitations did not record who redeemed them. Ask for a fresh code at cutover.
UPDATE codes SET expires=0 WHERE expires>unixepoch();
--> statement-breakpoint
CREATE TABLE invite_redemptions (
  code_hash TEXT PRIMARY KEY,
  listener TEXT NOT NULL REFERENCES listeners(id) ON DELETE CASCADE,
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX invite_redemption_expiry ON invite_redemptions(expires);
--> statement-breakpoint
CREATE INDEX invite_redemption_listener ON invite_redemptions(listener);
--> statement-breakpoint
CREATE TRIGGER reserve_redeemed_code BEFORE INSERT ON codes
WHEN EXISTS (SELECT 1 FROM invite_redemptions WHERE code_hash=NEW.code_hash AND expires>unixepoch())
BEGIN
  SELECT RAISE(ABORT,'invite already redeemed');
END;
