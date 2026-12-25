# GrowUp AI Bot — working local prototype

A commerce bot for the GrowUp AI university project: product lookup, English/Bangla/Banglish search, COD order requests, seller approval, and human handoff. **Facebook Messenger is the first target channel.** Customers can eventually use the bot inside Messenger; they do not need a separate shopping website.

This package is a working local prototype, not a completed commercial SaaS or an independently audited security product. It includes a terminal customer simulator and terminal seller tools. A graphical seller dashboard is a next milestone.

## Run the complete demonstration

Install **Node.js 22.16+** and run `npm install` once. No paid account is needed for the local demo. To put it online (Supabase + Vercel), see [DEPLOY.md](DEPLOY.md). The graphical seller portal is described in [PORTAL_README.md](PORTAL_README.md).

```bash
node --version
npm install
npm run demo
npm test
```

The demo starts its own temporary HTTP server and in-memory database, uses fictional customer details, and demonstrates a purchase, seller approval, stock updates, cross-seller denial, and human handoff. It makes no external requests.

## Run an interactive bot

From the extracted project folder:

```bash
npm run setup
npm run core
```

In a second terminal in the same folder:

```bash
npm run chat
```

Setup creates a demo seller and three products, a private database, a random encryption key, and private access credentials. Repeated setup refuses to overwrite an existing setup. Keep `.env` and `.local-credentials.json` private. Do not commit them or paste their contents into chat. If you move the database, preserve the matching encryption key; losing it makes the encrypted records unreadable.

Try this fictional conversation:

```text
hello
kalo t shirt price
/buy TSHIRT-BLK-M 1
Nila Demo
01700000000
Demo House 1, Example Road, Dhaka
/confirm
/orders
```

The demo shirt costs BDT 650 and delivery costs BDT 60: the reviewed total is BDT 710. The order remains `pending_seller_confirmation` until the seller accepts it. **Pending requests do not reserve inventory.** Stock decreases atomically on seller acceptance. Phone validation checks Bangladesh number format, not number ownership. Use fictional data in the course demonstration.

Other customer commands:

| Command | Effect |
|---|---|
| `/catalog` | Lists products with exact SKU, variant, price and available stock |
| `/buy SKU 2` | Starts a request for a specific variant and quantity |
| `/code EID10` | Uses a seller's coupon code for the order |
| `/confirm` | Submits the reviewed request to the seller |
| `/orders` | Shows requests belonging to this conversation |
| `/human` | Pauses automated replies for seller assistance |
| `/cancel` | Discards an unfinished draft; does not cancel an existing order |
| `/lang bn` or `/lang en` | Changes reply language |
| `/inbox` | Terminal-only command to read seller replies and chat history |
| `/exit` | Exits the terminal client |

The local fallback recognises catalogue keywords and commands. It does not offer unrestricted natural-language intelligence. If it cannot answer from the catalogue, it hands the conversation to the seller. Natural-language product search can be augmented by the optional AI adapter below; order actions still use explicit commands in this first version.

## Seller controls

In another terminal:

```bash
npm run seller -- products
npm run seller -- orders
npm run seller -- confirm ORDER_ID
npm run seller -- reject ORDER_ID
npm run seller -- handoffs
npm run seller -- messages CONVERSATION_ID
npm run seller -- reply CONVERSATION_ID "I can help with that."
npm run seller -- resume CONVERSATION_ID
npm run seller -- outbox
npm run seller -- inbox
```

Replace the uppercase identifiers with IDs returned by the commands. Local `reply` records a message in the simulator; it does not send a Messenger message. For a connected test Page, human operators should reply in the Page inbox while the bot is paused. `resume` clears any unfinished checkout. Customer messages cannot undo a handoff.

To add or update a product, save a JSON file and import it:

```json
{
  "sku": "TSHIRT-BLK-M",
  "name": "Cotton T-shirt",
  "variant": "Black / M",
  "price_minor": 65000,
  "stock": 8,
  "keywords": ["tshirt", "black", "kalo", "কালো", "টি-শার্ট"]
}
```

```bash
npm run seller -- upsert product.json
```

`price_minor` uses paisa: BDT 650.00 is `65000`. Product import sets the current available stock; it is not a stock movement ledger. CSV import is available in the portal (see PORTAL_README.md). External inventory synchronisation is future work. The local catalogue list is bounded to 200 SKUs; keep the course dataset below that limit.

## Optional AI replies (Claude)

After setup, edit `.env` locally (get a key at https://console.anthropic.com):

```dotenv
AI_ENABLED=true
ANTHROPIC_API_KEY=your_own_key
ANTHROPIC_MODEL=claude-haiku-5-5
```

Restart the server. For free-text product questions while browsing, Claude writes a short answer in the customer's language and picks matching SKUs from this seller's catalogue, using structured JSON output. It cannot submit orders, set prices, set quantities, modify stock, or operate seller endpoints. Any answer containing a digit, currency word or link is discarded, and exact prices and availability are always appended from the database. Greetings, commands, delivery/COD questions and every checkout stage are answered locally and never call the model. A minimisation filter blocks obvious phone numbers, email addresses, and address phrases; it is not a guarantee that arbitrary free text contains no personal information. Decide your privacy notice and provider data policy before using real customer data.

The adapter uses the official Anthropic SDK with a 15-second timeout, one retry, output validation, an SKU allowlist, process-local concurrency and per-seller request limits. If it fails, refuses, or returns something invalid, catalogue rules answer instead and a one-line reason (never the key or customer text) is printed. These limits are not a substitute for production spend controls.

## Facebook Messenger

See [the Messenger setup guide](docs/MESSENGER.md). The package includes:

- GET verification challenge and raw-body signed POST webhook validation.
- Sellers connect their own Facebook Page from **Channels → Connect Facebook Page** (Facebook Login); Page tokens are stored encrypted, one shop per Page.
- Exact Page-to-seller binding and Page-scoped customer mapping.
- Durable encrypted inbox, event deduplication and encrypted reply outbox.
- Dry-run preview by default; no external sending until explicitly configured for live mode.
- An outbound Send API helper, with one attempt and ambiguous failures marked for review.
- A conservative 24-hour reply limit. No proactive marketing, message tags, or special ad-window handling.

The core API binds to loopback. Online, the Railway deployment exposes the webhook at `https://<your-domain>/webhooks/messenger` (the portal forwards only that route). For a local Meta test, expose **only** `/webhooks/messenger` through an HTTPS tunnel. Never forward the entire local API. Meta credentials, permissions, Page subscription, and public-use approval are separate from writing this code. The course can be demonstrated locally while access is being arranged. Use the seller `inbox` command to review incoming events, including stale messages and processing failures; these are not silently retried after acknowledgement.

## Implemented safeguards and limits

| Implemented and tested | Still needed before a commercial launch |
|---|---|
| Seller and conversation token scoping; forged tenant fields rejected | User accounts, secure recovery, MFA and staff roles |
| High-entropy bearer tokens stored as hashes | Managed credential lifecycle and audited onboarding |
| AES-256-GCM encrypted customer details, messages, state, and queue payloads | Isolated key management, rotation, retention and deletion workflows |
| SQL parameters and ownership checks | PostgreSQL deployment and defence-in-depth tenant isolation |
| Idempotent requests and atomic stock deduction | Broader inventory/returns rules and external inventory reconciliation |
| Provider signature checks and exact Page binding | Real Meta permission review and live end-to-end tests |
| Deterministic prices, totals and order transitions | Wider multilingual evaluation, easier natural-language checkout and button UX |
| Local request, body-size and AI limits | Distributed quotas, monitoring, load testing and incident response |
| Human pause and seller-controlled resume | Full seller inbox and durable human/automation coordination |

Field encryption protects a stolen database file when the key is separate. It does not protect records from an attacker who controls the running application and its encryption key. The package deliberately refuses `NODE_ENV=production` and non-loopback binding in its normal entry point. Removing that check does not make it production ready.

## Structure

```text
src/server.mjs       HTTP API, authorization, bot orchestration, inbox/outbox worker
src/store.mjs        Postgres persistence, tenant scoping, encryption and stock transactions
src/db.mjs           Postgres access: Supabase via pg, or embedded PGlite locally/tests
src/security.mjs     Validation, crypto helpers, quotas and request parsing
src/engine.mjs       Deterministic bilingual shopping conversation
src/intent.mjs       Optional AI search-only adapter
src/messenger.mjs    Messenger signature, parsing, verification and sending helper
scripts/            Setup, interactive chat, seller commands and self-contained demo
test/               Engine, HTTP isolation/business logic, Messenger and AI mock tests
docs/               Project plan, API guide, Messenger setup and verification report
```

See [the project plan](docs/PROJECT_PLAN.md) for the five-week implementation schedule and [the verification report](docs/VERIFICATION.md) for what was and was not tested.
