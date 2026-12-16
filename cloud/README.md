# Mementa family archive

A storyteller shares a ten-minute, six-digit code from Mementa on their iPhone. Listeners sign in on the website and enter the code. Several listeners can join the same archive. The phone can replace the code, list its listeners, and revoke a listener’s membership. Revocation also expires the current code.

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

## Sites deployment

The default `node scripts/build.mjs` command targets the Sites gateway. It uses the gateway’s authenticated ChatGPT identity and its sign-in and sign-out routes. Use this artifact only behind Sites, which authenticates calls and controls its identity headers. Account-owned Wrangler deployments target `dist/standalone/index.js`, which authenticates browser sessions directly. Each build compiles its provider separately.

## Speech and translation

The storyteller's phone syncs recognized speech and generated translations. Selecting a language opens an existing translation or starts processing. Supported Chrome browsers can translate locally. Other browsers request a translation from the storyteller's phone. The reader shows when the phone has yet to sync the requested text. Subscription billing is a separate production integration.

## Local verification

Use Node 24. The tests use temporary SQLite and private object-storage fixtures, synthetic users, and locally generated signing keys. The mock Apple service verifies the ES256 client assertion and returns signed identity tokens for validation. No Apple account or Cloudflare deployment is required.

```sh
npm test
node scripts/validate-artifact.mjs
```
