# Mementa hosted family archive

The iPhone holds the storyteller’s device credential in its Keychain and generates six-digit family codes. A listener signs in at the website and enters a current code. Multiple listeners can join during its ten-minute lifetime. Issuing another code replaces the previous one. The phone can list and revoke individual listeners. Removing a listener also expires the current code.

This free pilot runs as a Cloudflare ES module Worker on Sites. D1 stores memberships and transcript metadata. A private R2 binding stores recordings. Listener identity comes from the Sites gateway. The Worker checks the signed-in identity and family membership on every library, text and audio request. Keep the Worker behind the Sites gateway. Forwarded identity headers must come exclusively from an authenticating gateway. Device secrets and code hashes stay out of URLs and source control.

The pilot admits up to 100 family archives and caps each at 64 MiB of audio. One recording can use the full allowance. Code issuance and redemption have rate limits. A code rotation leaves existing memberships active. Revoke a listener on the phone to end their access.

## Speech and translation

Recordings can play as soon as their audio syncs. Original text appears when the storyteller’s iPhone syncs speech recognition. Choosing a language opens a synced translation immediately. Supported Chrome browsers can translate on the listener’s own device. Where that is unavailable, the site requests a translation from the storyteller’s iPhone. The reader shows the pending state until text arrives. Native Apple login, subscription billing and a server-side inference provider require separate production configuration. The pilot uses ChatGPT sign-in.

## Build and test

Run with Node 24. The build packages the public web assets into the Worker module. Tests use temporary in-memory SQLite and object storage with synthetic users and audio.

```sh
node scripts/build.mjs
node scripts/validate-artifact.mjs
node scripts/test.mjs
```

The Site's migration files live under `drizzle/`. Its logical storage bindings are `DB` and `BUCKET`. Publish the built artifact and migrations through Sites. Point the iPhone's `archive.json` manifest at the live HTTPS origin after mobile API access is enabled. The storyteller's secret stays on the phone. Each family member signs in to the website with their own account.
