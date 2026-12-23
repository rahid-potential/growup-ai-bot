# Facebook Messenger connection

The university MVP includes a Messenger adapter with signed-event validation and a bounded reply helper. The local chat simulator remains available so the presentation does not depend on Meta approval. This package has not sent a live Facebook message or been approved by Meta.

## What belongs to the adapter

`src/messenger.mjs` exports:

- `verifyMessengerSignature(rawBody, signature, appSecret)`: authenticates the exact raw HTTP bytes using HMAC-SHA256. Invalid input returns `false`.
- `verifyMessengerChallenge(url, verifyToken)`: returns a valid GET verification challenge or `null`.
- `parseMessengerEvents(rawBody, {pageId})`: accepts an owned Page's customer text messages and returns provider message ID, sender ID, Page ID, text and timestamp. Validate the signature before calling it. Echoes, receipts and nontext messages are ignored. Malformed or misrouted events reject the whole payload.
- `sendMessengerReply({pageId,pageToken,graphVersion,recipientId,text,fetchImpl})`: makes one outbound `RESPONSE` attempt to the fixed `https://graph.facebook.com` origin. It has an eight-second timeout, refuses redirects, and does not retry. Tests inject a fake `fetchImpl`; normal integration leaves it unset.

Page/sender IDs must be numeric strings of 1-64 digits. The parser accepts at most 50 events and 256 KiB per body, with text at most 2,000 JavaScript string units. A tighter HTTP body limit may apply in the server. Nontext messages require a future adapter extension and an appropriate support fallback.

Signature validation authenticates a webhook; it does not prevent replay. The application must persist and deduplicate provider message IDs, bind every sender to the Page's seller, and authorize every conversation read. Do not accept seller IDs or customer IDs from public request fields as proof of identity.

## Application integration

The intended endpoint is `GET` and `POST /webhooks/messenger`:

1. GET: validate the configured verify token and return only the challenge as plain text. Never log the URL's query string.
2. POST: capture raw bytes, enforce a body limit, validate the signature, then normalize the payload.
3. Resolve the configured Page to `MESSENGER_TENANT_ID`. Persist accepted events in the encrypted inbox before returning HTTP 200. Tenant selection never comes from the webhook request's arbitrary fields.
4. Deduplicate events and process each conversation in order in the local background queue. Store the generated reply in the encrypted durable outbox.
5. Keep outbound delivery in **dry-run mode by default**. A local demo records replies without contacting Facebook. The seller-authenticated `GET /api/messenger/outbox` endpoint provides a preview.
6. Enable live delivery only after secure hosting, permissions, credentials, destination mapping and policy checks are configured. `MESSENGER_MODE=live` is an explicit opt-in; it requires Page credentials and an explicit Graph version. Never toggle live mode merely to run tests.

A network timeout can happen after Meta accepted an outbound message. The integration makes at most one send attempt and marks failed or uncertain delivery `needs_review`; blindly retrying can produce duplicate replies. This conservative tradeoff can lose a reply, so a seller must inspect and resolve these records. Incoming retries must never create another order. Use `npm run seller -- inbox` (or seller-authenticated `GET /api/messenger/inbox`) to review failed/stale inbound messages. A newly delivered event older than that sender's last accepted timestamp is held for review instead of applied to a later checkout stage. This prototype does not automatically reorder or retry those events. Durable records exist, but this local, single-process prototype is not a production worker/recovery system.

## Sellers connect their own Pages (Facebook Login)

One Meta app belongs to the platform. Each seller connects their own Page from **Channels → Connect Facebook Page**:

1. `POST /portal/messenger/start` (signed-in seller) stores a hashed one-time `state` and a hashed browser nonce for 10 minutes, sets the nonce in a `SameSite=Lax` HttpOnly cookie, and returns the facebook.com login address.
2. Facebook redirects to `GET /portal/messenger/callback?state&code`. The session cookie is `SameSite=Strict`, so it is not sent here; the state (single use) and the nonce cookie identify the seller. The server exchanges the code for a long-lived user token, reads `me/accounts`, keeps Pages whose role can send messages, and stores them encrypted for 10 minutes. The user token is not stored.
3. The seller chooses one Page (`POST /portal/messenger/connect`). The server subscribes the Page to the app (`POST /{page-id}/subscribed_apps`, field `messages`) and stores the Page token encrypted in `messenger_pages`. A Page connected to another shop is refused (409).
4. Webhooks are routed by each entry's Page ID to its seller; Pages nobody has connected are ignored. Replies are sent only with the token of the Page the customer wrote to, and only while that Page still belongs to the same seller (otherwise the reply is marked `disconnected`).
5. `DELETE /portal/messenger` (seller) or `DELETE /admin/messenger/{tenant-id}` (admin) removes the token and unsubscribes the Page.

The older single-Page settings (`MESSENGER_PAGE_ID`, `MESSENGER_TENANT_ID`, `MESSENGER_PAGE_TOKEN`) still work alongside connected Pages.

### Test without Facebook

**Channels → Test Messenger** works before any Meta setup. The seller writes as a customer; the server builds a real Messenger webhook body and runs it through the same parser, inbox, deduplication, conversation link, bot and outbox (`POST /api/messenger/simulate`, seller-authenticated). Only the signature check is skipped. Replies are stored with status `test` and are never sent to Facebook, even with `MESSENGER_MODE=live`. "New test customer" starts a fresh chat.

### Real test in Development mode (no App Review needed)

People with a role on the Meta app (admin, developer, tester) can use it fully while it is in Development mode:

1. Create the Meta app (steps below) and a Facebook Page of your own for testing.
2. Set `MESSENGER_APP_ID`, `MESSENGER_APP_SECRET`, `MESSENGER_VERIFY_TOKEN`, `MESSENGER_GRAPH_VERSION` and `MESSENGER_MODE=live` in Vercel, then redeploy.
3. Paste the webhook and redirect addresses from the admin **Messenger** page into the Meta dashboard.
4. As a seller: **Channels → Connect Facebook Page**, choose the test Page.
5. From a Facebook account with a role on the app, message the Page. The bot's reply arrives in Messenger, and the message appears under **Recent activity**.

### Platform setup (admin, once)

1. At developers.facebook.com create an app (type **Business**). Add the **Messenger** and **Facebook Login** (or Facebook Login for Business) products.
2. Facebook Login → Settings → **Valid OAuth Redirect URIs**: `https://<your-domain>/portal/messenger/callback`.
3. Messenger → Webhooks: callback URL `https://<your-domain>/webhooks/messenger`, verify token = `MESSENGER_VERIFY_TOKEN`, subscribe to the `messages` field.
4. Set in the hosting settings: `MESSENGER_APP_ID`, `MESSENGER_APP_SECRET` (App settings → Basic), `MESSENGER_VERIFY_TOKEN` (random, 24+ characters), `MESSENGER_GRAPH_VERSION` (e.g. `v23.0`), and `MESSENGER_MODE=live` when replies should be sent. With Facebook Login for Business, also `MESSENGER_LOGIN_CONFIG_ID`.
5. While the app is in development mode, only people with a role on the app (App roles → add as tester) can connect. For everyone else: App Review for `pages_show_list`, `pages_messaging`, `pages_manage_metadata`, plus Business Verification.

The admin **Messenger** page shows both addresses and whether the app settings are complete.

## Meta setup for an approved test or later pilot

1. Create or select a Meta developer app and a Facebook Page that the seller controls. Add the Messenger use case/product available in the current App Dashboard.
2. Configure the required Page permissions, Page access token, and webhook subscriptions. Follow Meta's current setup instructions; the exact dashboard flow can change.
3. Store the app secret and Page token in server-side secrets. Create a separate random webhook verify token. Neither token belongs in frontend code, URLs, screenshots, source control, or presentation slides.
4. Set an explicit supported Graph API version. This adapter has no `latest` fallback. Pick the version shown for the app in Meta's current documentation and dashboard.
5. Meta needs public HTTPS with a valid certificate. For an authorized local test, forward **only `/webhooks/messenger`** through the HTTPS forwarding/proxy route. Never expose `/api/*`, seller controls, local credentials, or the whole local server through a tunnel. The loopback-only listener and refusal to start with `NODE_ENV=production` are intentional; production hosting and a deployment review are a later step.
6. Add authorized app-role testers for a development demonstration. Public use beyond applicable test access requires the relevant approval/access level. Do not promise a review completion date.
7. Test signed messages, invalid signatures, duplicate delivery, unknown products, seller handoff, and order creation using authorized accounts before a pilot.

Keep these configuration values server-side (the root server's configuration is authoritative):

| Setting | Purpose |
| --- | --- |
| `MESSENGER_APP_SECRET` | Validate signed POST bodies |
| `MESSENGER_VERIFY_TOKEN` | Verify GET subscription requests |
| `MESSENGER_PAGE_ID` | Bind incoming events to the owned Page |
| `MESSENGER_TENANT_ID` | Bind the configured Page to an existing seller |
| `MESSENGER_PAGE_TOKEN` | Authenticate outbound Page messages |
| `MESSENGER_GRAPH_VERSION` | Explicit `vNN.N` Graph version |
| `MESSENGER_MODE=dry-run` | Record replies without external delivery |

The low-level send helper cannot check consent or the messaging window by itself. The server checks the trusted inbound timestamp, rejects implausible future timestamps beyond a five-minute allowance, and restricts automated `RESPONSE` replies to 24 hours. It deliberately does not apply ad-window extensions or special message tags. A request queued within the window can still become ineligible before delivery; check again at send time.

When a conversation is handed off, the bot pauses. For this Messenger prototype, the seller should reply through the Meta Page inbox. A seller reply recorded through the local simulator API stays local and is not delivered to Messenger. A synchronized shared human inbox is a later feature; after handling the customer, the seller can explicitly resume automation.

## Current platform constraints

As checked on 9 December 2026:

- Messenger's standard window is normally 24 hours. Current policy allows up to seven days for qualifying conversations started through Click-to-Messenger/Click-to-Direct advertisements; do not assume this exception applies to every chat.
- The separate Human Agent extension is for manual support. Do not label automated messages as human messages to extend delivery permissions.
- Development access and public access differ. The Messenger Quick Start describes role-based testing before public App Review approval.
- Recheck current permissions, account status and messaging policy before live launch. Code cannot grant Meta approval.

## Primary references

- [Messenger Quick Start](https://developers.facebook.com/docs/messenger-platform/getting-started/quick-start)
- [Messenger and Instagram messaging policy](https://developers.facebook.com/documentation/business-messaging/messenger-platform/policy)
- [Send API reference](https://developers.facebook.com/documentation/business-messaging/messenger-platform/reference/send-api)
- [Meta webhook signature validation](https://developers.facebook.com/docs/graph-api/webhooks/getting-started)
- [Messenger webhooks](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/webhooks-for-messenger/)

Run the adapter checks without credentials or network requests:

```bash
node --test test/messenger.test.mjs
```
