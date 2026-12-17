# Mementa family archive

A storyteller shares a single-use, six-digit code from Mementa on their iPhone. Each code is valid for 30 minutes. Listeners sign in on the website and enter the code. Generate a fresh code for each relative. Each listener keeps their membership when the storyteller issues another code. The phone can replace the code, list its listeners, and revoke a listener’s membership. Revocation also expires the current code.

The Worker checks membership on every library, transcript and audio request. D1 stores memberships and private transcript metadata. R2 stores audio behind the Worker. Each recording and transcript belongs to one family. The current pilot caps storage at 64 MiB per family and supports up to 100 families. Audio and completed translations remain available while the storyteller’s device is offline.

## Recording visibility

Listeners can move a recording to Deleted recordings and restore it later. This choice and the New indicator follow their membership across the website and iPhone. Opening a recording explicitly or playing it on the website marks it seen. A storyteller can permanently delete a recording for the whole family. The Worker removes its shared audio, transcript, translations and listener preferences and retains the recording ID to reject an older upload.

Listener requests use the existing session and action headers. The normal `GET /api/families/{family}/memories` lists active recordings and includes `isNew`. Set `deleted=1` to list that listener’s deleted recordings. Post `{"deleted":true}` or `{"deleted":false}` to the recording’s `/visibility` endpoint and post to `/seen` to mark it seen. The storyteller’s bearer-authenticated `DELETE /v1/memories/{id}` can be safely retried. An upload to that deleted ID returns HTTP 410.

### Personal tags

A listener can add up to 32 personal tags per recording. Tags are trimmed, allow up to 60 Unicode code points, and retain the first spelling of case-equivalent duplicates. Personal tags stay with a listener’s recording through trash and restore. Removing the listener or permanently deleting the recording erases their tags.

List and detail JSON include `personalTags` in insertion order alongside the storyteller’s shared `tags`. A listener can post `{"tag":"Summer","action":"add"}` or `{"tag":"Summer","action":"remove"}` to `/api/families/{family}/memories/{id}/tags`. Both return `{"personalTags":[...]}`. Adding an existing tag or removing an absent tag is idempotent. The optional `q` list parameter searches recording titles, shared tags, transcript excerpts and the requesting listener’s personal tags before pagination.

## Account-owned Cloudflare Worker with Apple sign-in

Open the canonical website in a normal browser, including Safari on iPhone. The listener signs in with Apple and then enters a storyteller's code. This build uses an opaque, seven-day browser session. Account membership follows Apple’s verified subject identifier, including when a listener uses Hide My Email. Changing the provider requires listeners to pair again unless you build an explicit, verified account-linking flow.

1. Configure Sign in with Apple for a primary App ID, an associated web Services ID, a signing key, and the canonical HTTPS domain. Register the exact return URL `https://YOUR-DOMAIN/auth/apple/callback`. Use the Services ID for the website’s client ID.
2. In your own Cloudflare account, provision a D1 database and private R2 bucket. Keep public bucket access disabled. Copy `wrangler.example.toml` to `wrangler.toml`. Fill in the hostname and storage resources. Set `PUBLIC_ORIGIN` to the matching HTTPS origin without a trailing slash. Set `APPLE_CLIENT_ID`, `APPLE_TEAM_ID` and `APPLE_KEY_ID`. The example uses a custom domain. If using a workers.dev origin, enable it in Wrangler, remove the custom-domain route, and register that exact hostname and return URL with Apple.
3. Supply the full Apple-issued PKCS#8 `.p8` key as the Worker secret `APPLE_PRIVATE_KEY`. Keep it outside the repository and public assets. Rotate the key by updating the secret and key ID together. The Worker signs a short-lived client assertion for each code exchange.
4. Apply D1 migrations, build the standalone Worker and deploy it to your account. The commands below act on the resources in your completed local Wrangler configuration. Secret provisioning and deployment are separate operator actions.

```sh
npx wrangler d1 migrations apply DB --remote
node scripts/build.mjs standalone
npx wrangler deploy --dry-run
npx wrangler deploy
npx wrangler secret put APPLE_PRIVATE_KEY
```

The dry run packages the Worker, including the HTML, JavaScript, CSS and artwork. Login returns a configuration error until the secret is available. Before changing the phone’s discovery manifest, sign in on the deployed host with a test Apple account, redeem a temporary code, play a test recording, revoke the listener, and confirm the recording is inaccessible after reload.

Apple returns an authorization code to the callback by form POST. The Worker requires a short-lived browser cookie and a single-use state matching a D1 transaction. It exchanges the code with Apple and verifies the identity token’s RSA signature, key ID, issuer, web audience, nonce, and timestamps. Browser sessions use random tokens in Secure, HttpOnly cookies. D1 stores their hashes. Sign-out revokes the server session. [Apple web configuration](https://developer.apple.com/documentation/signinwithapple/configuring-your-webpage-for-sign-in-with-apple) · [Apple token exchange](https://developer.apple.com/documentation/signinwithapplerestapi/generate-and-validate-tokens) · [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

### Native iPhone listener

The iPhone posts to `/auth/native/challenge`, receives `{challenge, nonce}`, and passes the nonce unchanged to Apple's authorization request. It posts `{challenge, identityToken}` to `/auth/native/session` with JSON content type. The standalone Worker consumes the challenge once within ten minutes. It verifies Apple's signature, issuer, expiry, nonce and the fixed app audience `app.mementa.recorder` before returning `{token}`. The phone sends this opaque seven-day token as `Cookie: __Host-mementa-session=<token>` to the archive over HTTPS. Website and native listeners share family memberships when Apple groups the Services ID with the app's primary App ID. Both clients can revoke their current session through `POST /auth/logout` with the archive's Origin header.

## New-memory push notifications on iPhone

After iOS authorizes notifications and supplies a device token, the signed-in app sends `PUT /api/push/devices/{installationID}`. Use a persistent installation UUID, the current Apple session cookie, the archive Origin, `X-Mementa-Action: portal`, and a JSON body with `token` (the complete hexadecimal APNs token) and `environment` (`sandbox` for development, `production` for TestFlight and the App Store). A successful registration returns `200 {}`. Re-register on token or session changes. To opt out, send `DELETE` to the same path with the same session and action headers. This works while provider credentials are missing. A missing provider configuration returns 503 on registration.

The first successful insert of a recording atomically queues one alert per opted-in installation belonging to a currently paired listener. The database does not enqueue historical recordings, metadata edits or upload retries. The Worker can send immediately after upload. A once-per-minute Cron Trigger drains the remaining queue and retries transient failures with backoff for up to 24 hours. Removing a registration, membership, session or recording clears the associated jobs. The sender rechecks eligibility and skips recordings the listener has already seen or moved to Deleted recordings.

Alerts contain opaque family and memory IDs, `type: "new-memory"`, and the generic localization key `A new memory is ready to listen to.`. Register this sentence in the app’s default Localizable strings, with the English value identical. The app must recheck its authenticated membership when opening an alert. Apple controls delivery after accepting a request. An alert already handed to Apple may still arrive after revocation. Its provider expiry is bounded by the server session’s expiry and the queue’s 24-hour lifetime. Retries reuse a collapse ID. An interrupted acknowledgement can cause a repeat alert.

For the account-owned Worker, configure these bindings using Wrangler secrets or the Cloudflare dashboard.

- `APNS_TEAM_ID` identifies the Apple Developer team.
- `APNS_KEY_ID` and `APNS_PRIVATE_KEY` identify the **production** APNs signing key and its full PKCS#8 PEM file.
- `APNS_SANDBOX_KEY_ID` and `APNS_SANDBOX_PRIVATE_KEY` identify the separate **sandbox** APNs signing key and PEM file.

Authorize each environment’s key for the `app.mementa.recorder` topic. Keep private keys outside the repository. The native build needs the Push Notifications capability and an appropriate `aps-environment` entitlement. Before rollout, apply D1 migration `0006_memory_push.sql`, deploy the standalone Worker and its minute cron, and verify a physical development device and a TestFlight device separately. APNs HTTPS submissions require HTTP/2. [Apple provider keys](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns) · [Sending alerts to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns) · [Worker Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)

## Sites deployment

The default `node scripts/build.mjs` command targets the Sites gateway. It uses the gateway’s authenticated ChatGPT identity and its sign-in and sign-out routes. Use this artifact only behind Sites, which authenticates calls and controls its identity headers. Account-owned Wrangler deployments target `dist/standalone/index.js`, which authenticates browser sessions directly. Each build compiles its provider separately.

## Speech and translation

The storyteller's phone syncs recognized speech and generated translations. Selecting a language opens an existing translation or starts processing. Supported Chrome browsers can translate locally. Other browsers request a translation from the storyteller's phone. The reader shows when the phone has yet to sync the requested text.

## Listener subscriptions

Mementa checks each paired space independently. The newest recording by its recorded date is free, even if a listener has moved it to Deleted recordings. A verified subscription unlocks earlier audio, audio downloads, transcripts and translations in that listener's paired spaces. Lists still show titles, dates and tags. Locked transcript text is unavailable in excerpts and search results. Access checks apply to full audio, range requests and HEAD requests. Each new listener needs their own six-digit code. The first authenticated account to redeem the code joins the family. That account can retry until the original 30-minute expiry, including after the storyteller issues a new code. Revoking membership also cancels the listener’s redemption receipt.

On iPhone, sign in, fetch `GET /api/entitlement` and pass the returned UUID to StoreKit as `.appAccountToken(...)` when purchasing `app.mementa.listener.monthly`. The response contains `appAccountToken`, `hasFullAccess`, `source` (free, subscription or pilot) and `expiresAt` (ISO date or null). Submit a verified StoreKit transaction ID as a **decimal string** to `POST /api/entitlement/storekit` with JSON `{"transactionID":"…"}`, the Apple listener cookie, Origin and portal action header. Restore uses the same endpoint. Both clients read the same server entitlement. Older list rows have `isLocked: true`. Direct requests for protected content return HTTP 402 and `code: "subscription_required"`.

Create the In-App Purchase key in App Store Connect. Set the Worker secrets `STOREKIT_ISSUER_ID`, `STOREKIT_KEY_ID` and `STOREKIT_PRIVATE_KEY` using the issuer ID, key ID and PKCS#8 private key. Configure the auto-renewable subscription in App Store Connect with its pricing, availability and review information. The production Worker signs short-lived API assertions for `app.mementa.recorder` and contacts Apple's fixed production HTTPS endpoints directly. It fetches transaction information and the current subscription lineage, and checks the authenticated account's token, environment, bundle, product, ownership, expiration and revocation. In the billing grace period it checks the renewal's grace expiry. The client sends no trusted purchase claims. The Worker checks again on access every 15 minutes and at expiry. A stale response cannot unlock previous recordings during an Apple outage. [Apple transaction lookup](https://developer.apple.com/documentation/appstoreserverapi/get-transaction-info) · [Apple subscription status](https://developer.apple.com/documentation/appstoreserverapi/get-all-subscription-statuses)

**Rollout.** Apply migrations through `0009_single_use_invites.sql` before deploying the matching standalone Worker. Migration 0007 snapshots the accounts that already have a family membership into `pilot_access`. Running new code does not create additional pilot grants. It adds independent entitlement and deletion-flow tables and a recording-order index. The previous Worker can continue serving sign-in and playback during migration. Keep the iPhone build that knows how to display locked recordings and purchase/restore ready before enabling paid limits. Verify an actual sandbox purchase, restore, renewal, expiry and Apple authorization revocation for dedicated test users before App Store release.

**App Review and TestFlight.** Sign in with any Apple ID and choose **Try the demo space**. The signed-in iPhone calls `POST /api/demo` with an empty JSON object and its normal listener headers. It receives `{familyID,familyName,isDemo:true}`. Repeating the request returns the same family without duplicating membership. This permanent, read-only synthetic space contains two short narrated stories, one in Polish and one in English. Each has text in English, Polish, German, French and Spanish. Original sample audio is bundled with the Worker and follows the same authenticated playback and Range routes as family recordings. No invitation, shared reviewer password, private family recording or test transaction is bundled.

Pass the returned family ID to `GET /api/entitlement?familyID=…` and include `familyID` alongside `transactionID` when purchasing or restoring. A reviewer can play the newest sample and select English translation before subscribing. Open the older sample, complete Apple's sandbox monthly purchase, and verify playback and translation there. Sign in to the website with the same account to check cross-platform access. To exercise restoration, reinstall or sign in again and choose **Restore Purchases** with the demo selected.

The Worker checks Apple Production first. It can look up a purchase in Apple Sandbox only after a production 404 and only for a member evaluating the fixed demo family. An active sandbox response has `scope:"demo"`. Both web and native should present that access only inside the current demo. Live family authorization, downloads, searches, and the unscoped entitlement endpoint disregard sandbox records. Pilot grants apply to real paired spaces. Even a pilot listener can exercise the free and sandbox purchase flows in the synthetic space. A verified production subscription with `scope:"account"` also unlocks the demo. Restoring after deleting listener data requires the same signed-in subject and App Store account; pairing or opting into the demo again recreates memberships. The synthetic recordings in `fixtures` use original fictional texts and were generated offline using eSpeak NG. Migration 0008 seeds their metadata, text and translations. The demo family has no storyteller credential. Migration 0009 expires outstanding legacy invitations, which previously did not record who had used them. Existing family memberships survive the cutover.

**Delete a listener account.** On the website, open Account, confirm deletion and complete fresh Sign in with Apple. On iPhone, request a fresh native challenge, send its nonce with the Apple authorization request and then send `DELETE /api/account` with the authenticated session and JSON `{confirm:true, challenge, authorizationCode}`. The Worker verifies Apple's signed identity, nonce and matching subject, revokes the authorization at Apple, and deletes all listener sessions, pairings, personal tags, listening history, notification registrations, billing state and pilot access. Other listeners and the storyteller's recordings stay available. The account screen links to Apple's subscription management because deleting an app account does not cancel Apple billing. [Apple token revocation](https://developer.apple.com/documentation/signinwithapplerestapi/revoke-tokens)

## Local verification

Use Node 24. The tests use temporary SQLite and private object-storage fixtures, synthetic users, and locally generated signing keys. The mock Apple service verifies the ES256 client assertion and returns signed identity tokens for validation. No Apple account or Cloudflare deployment is required.

```sh
npm test
node scripts/validate-artifact.mjs
```
