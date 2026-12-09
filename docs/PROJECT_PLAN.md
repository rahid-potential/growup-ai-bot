# GrowUp AI — project assessment and build plan

Date: 9 December 2026. First channel: Facebook Messenger. Immediate goal: a working university project, followed by a business launch.

## 1. Decision

The proposal is technically feasible. Build a customer-service and order-taking bot with a small private seller control panel. A public shopping website is optional: the customer can interact entirely inside Messenger. The backend, database, and seller controls are still necessary because the bot needs a trusted source of product facts and a place for the owner to approve orders and handle exceptions.

The five-week, two-student proposal can support a focused course MVP. It should not promise a production-ready multi-channel SaaS, unrestricted autonomous selling, or perfect security within that period. A commercial launch requires a separate deployment, access, reliability, and security milestone.

The implementation supplied with this plan is a tested local prototype. It demonstrates the bot and its security boundaries with terminal clients. It does not include the seller web dashboard, self-service seller registration, live Meta approval, or an externally tested AI model integration.

## 2. What the proposal asks for

Source: the supplied three-page CSE 3292 startup proposal. Pages 1–2 identify small online sellers in Bangladesh, repeated social-media enquiries, seller-maintained product data, Bangla/Banglish support, order collection, and human handoff. Page 2 correctly allows a simulator while platform approval is pending and postpones courier and external website synchronisation. Page 3 describes subscription revenue and divides backend/AI and frontend/channel responsibilities between the two students.

The product promise should be: “Help a small seller answer product questions and collect accurate order requests, while keeping the seller in control.”

Avoid promising that it answers every question or never makes a language mistake. Banglish handling is a capability to test against real shop enquiries. A claim that it is better than competing products requires a comparative benchmark; it is not established by this proposal.

## 3. First release scope

| Include in the university MVP | Defer until the core flow works |
|---|---|
| One shop type, manageable product catalogue and variants | Many product categories and complex bundles |
| Messenger as the first channel; local simulator as demo fallback | Instagram, WhatsApp, TikTok and every other channel |
| Bangla, Banglish and English product enquiries | Unrestricted general-purpose chatbot behaviour |
| Product name, exact variant, current price and stock lookup | Voice/image shopping and visual similarity search |
| COD order request with customer review and seller approval | Online payments, autonomous refunds and discounts |
| Human handoff with bot pause | Fully autonomous complaint resolution |
| Small private seller control panel | Large marketing website, mobile app and elaborate analytics |
| Basic security and business-rule tests | Claims of enterprise security or high-volume capacity |

JSON product import is implemented in the starter. CSV import belongs in the seller-panel milestone. No courier, payment gateway, external stock source, or billing system is connected in this version.

## 4. Customer and seller workflow

1. The customer messages the business's Facebook Page.
2. The adapter verifies the webhook signature and identifies the connected seller and Page-scoped customer.
3. The bot searches only that seller's catalogue. AI may interpret an unclear product query; server code fetches and displays actual fields.
4. The customer chooses an exact product variant and quantity. Unknown sizes/colours are clarified or shown as alternatives, never represented as an exact match.
5. The bot asks for a name, Bangladesh phone number and delivery address. It gives the purpose before collecting the details. The current prototype validates number format; it does not verify ownership by OTP.
6. The bot displays the product, quantity, unit price, delivery cost, COD total and customer information.
7. The customer explicitly confirms the request. If the price changed since review, the bot displays the new amount and requests confirmation again.
8. The seller sees a pending order request and accepts or rejects it.
9. Acceptance checks and decreases stock in one database transaction. Repeated acceptance does not deduct stock again.
10. Unsupported questions move to human handoff. Automated replies remain paused until the seller explicitly resumes them.

Example: the catalogue contains a black medium T-shirt at BDT 650. The configured delivery charge is BDT 60. The customer reviews BDT 710, submits the request, and sees that seller approval is pending. If two customers request the final unit, both can submit pending requests, but only one seller acceptance can succeed. The other remains pending for a seller decision. Pending requests do not reserve inventory.

The normal state sequence is browse → name → phone → address → review → request submitted. Human handoff is an explicit separate state. The model cannot skip customer review, accept a seller order, or resume a handed-off conversation.

## 5. Architecture

### Customer channel

Messenger sends events to the webhook. A future WhatsApp or Instagram adapter can translate its own events into the same internal message structure. Each adapter must independently verify signatures, identity, permissions, rate limits and message-window rules.

### Trusted backend

The backend authenticates sellers and conversations, derives seller context from credentials or a verified channel connection, validates inputs, runs conversation transitions, reads product data, and applies order rules. It does not trust a tenant ID or product price supplied by a customer or language model.

### Catalogue and order storage

The local prototype uses SQLite through Node.js 24's built-in module so it can run without package installation or external services. For a commercial multi-seller deployment, use a maintained Node/TypeScript backend with PostgreSQL and properly configured migrations, connections and backups. Add database row-level security only when the request role and transaction-scoped tenant context are correctly designed; an owner/service role that bypasses policies is not protection.

### Worker and reliable delivery

The webhook acknowledges only after accepting valid work into a durable inbox. Processing and reply delivery happen separately. Provider event IDs deduplicate retries. The prototype has one process and a SQLite-backed worker. Commercial deployment should use dedicated workers and an appropriately durable queue/outbox design.

The supplied sender records an uncertain outbound outcome as needing review rather than blindly retrying. A provider timeout can occur after a message was sent. Exactly-once external delivery cannot be claimed from local deduplication alone.

### Seller interface

The starter provides private terminal controls. Build a small seller dashboard next with Overview, Products, Conversations/Handoffs, Orders and Settings. Five clearly separated pages are enough. Public marketing pages can follow after the bot's operation is validated.

### AI boundary

The optional model classifies product-search requests into allowlisted product IDs. It receives bounded catalogue labels and a bounded query. It does not receive checkout state or full customer history and has no order, stock, payment or administration tool. Replies about price and availability are generated from database values. The model's suggestions remain untrusted and cannot override explicit variant constraints.

## 6. Minimum data model

| Record | Responsibility |
|---|---|
| Seller/tenant | Shop identity, credentials and delivery settings |
| Product variant/SKU | Exact item, size/colour, integer price and available stock |
| Conversation | Tenant, trusted customer session or channel identity, language and state |
| Message | Scoped customer, bot or seller message with timestamp |
| Order request | Customer details, variant, quantity, immutable price snapshot and status |
| Channel connection | Authorized Page/account mapped to one seller |
| Incoming event | Provider event identity, encrypted payload and processing status |
| Reply outbox | Intended reply, recipient, send/preview/review status |
| Audit event | Seller/product/order actions without copying customer details into logs |

The prototype implements these concepts; the single Page connection is configured server-side rather than self-service OAuth. The production version should store connections with encrypted credentials and support connection revocation, ownership verification and token rotation.

## 7. Security plan

“High security” must mean specific controls and evidence. It is not a property obtained by choosing Node, Django, Next.js, or a particular AI model.

| Threat | Control | Starter status |
|---|---|---|
| Seller accesses another shop | Credential-derived seller context and ownership checks on every operation | Implemented; HTTP isolation tests |
| Customer accesses another customer's orders | Conversation-specific authentication and scoped order queries | Implemented; tests |
| Forged Meta event | Raw-body HMAC-SHA256, constant-time compare, exact Page binding | Implemented; simulated signed events |
| Replayed event creates another order | Persistent unique event keys and idempotent responses | Implemented; replay survives restart |
| Two approvals oversell the final unit | Atomic conditional stock update in transaction | Implemented; concurrent approval test |
| Prompt injection changes price | Deterministic pricing and restricted validated model output | Implemented; adversarial-input tests |
| Database theft exposes contacts | AES-256-GCM field encryption with associated context | Implemented; plaintext absence test |
| Stolen application host exposes data | Separate key management, least-privilege access and incident response | Production work |
| Flooding causes model cost | Bounded input/output, timeouts, rate and concurrency caps | Local limits; production budget/quotas still required |
| Owner account takeover | MFA, secure login/recovery, session management and role controls | Production/dashboard work |
| Operational outage loses orders | Monitoring, restore-tested backups, retries and recovery procedures | Durable local queue; operational work remains |

Encryption keys must be protected and recoverable separately from the database. Encryption does not protect against a fully compromised application that can use its key. API keys and Page access tokens belong in local environment configuration for development and a secret manager in production, never in a customer interface or source repository.

A limited personal-data filter is not comprehensive privacy protection. The product should disclose what it stores and why, minimise data sent to model providers, set retention and deletion policies, and test that exports and backups obey the same seller boundaries.

Before business launch, perform an independent application security review, deployment configuration review, backup restore drill and a load test reflecting the actual expected number of sellers and messages. Do not claim a capacity figure before measuring it.

## 8. Messenger connection plan

1. Use a Facebook Page owned by the project/business and a Meta developer app with Messenger capability.
2. Configure Page access, the relevant permissions and a supported Graph API version shown in the app documentation.
3. Put the app secret, random verification token, Page ID and Page token in the server environment. Never request a Facebook password.
4. Expose only the signed webhook endpoint through HTTPS for a controlled test. Keep all seller/customer simulator APIs private.
5. Verify the callback and subscribe the Page to the needed message events.
6. Test with authorized app-role accounts before opening public use. Follow Meta App Review requirements for the intended users and permissions.
7. Keep dry-run mode first and inspect the reply outbox. Then explicitly enable live mode for a controlled end-to-end test.
8. Verify live product replies, order request, seller handoff, duplicate event handling, message-window behaviour, and reconnect/revocation.

Current official Meta policy says standard Messenger/Instagram reply windows usually last 24 hours, with an eligible ad-origin exception that can extend some windows. This prototype deliberately uses a conservative 24-hour response limit and does not implement special extensions. A bot is not permitted to send unrestricted follow-ups simply because the code can call an API.

Public-use approval and operational credentials are external dependencies. Course completion should not depend on approval arriving by a particular date. Keep the local demo as a reliable fallback. Do not use browser scraping, personal-account automation, or Facebook passwords as substitutes for official integration.

## 9. Five-week implementation schedule

This is a proposed delivery schedule, not a guarantee. The supplied prototype accelerates the core workflow; the UI and live integration still require work.

| Week | Main work | Definition of done |
|---|---|---|
| 1 | Requirements, product variants, seller identity/ownership, private dashboard shell | Seller can maintain catalogue; another seller cannot access it |
| 2 | Bot search, bilingual replies, clearer choice buttons, human handoff | Product facts match the catalogue; unknown questions pause for a human |
| 3 | COD checkout, request review, seller order dashboard | Duplicate requests and approvals are safe; stock cannot go negative |
| 4 | Messenger connection, signed events, durable processing and inbox | Approved test users complete the flow; simulator remains available |
| 5 | Error recovery, security review, usability tests, documentation and presentation | Demo, negative tests, known limitations and teacher explanation all ready |

Suggested team split follows the proposal: member 1 leads backend, data model, AI boundaries and order correctness; member 2 leads seller dashboard, customer interaction design and channel setup. Both participate in tests and presentation. Review permissions and order logic together because those are business risks, not just backend tasks.

## 10. What to measure before selling the product

- Product-answer correctness: prices, stock and variants match stored facts.
- Bangla/Banglish handling: record representative anonymised enquiries and expected outcomes; measure clarification and handoff rates.
- Checkout completion: customers can select the intended variant and understand that requests await approval.
- Duplicate rate and stock correctness: retries and repeated button presses do not create duplicate effects.
- Seller workload: measure how many conversations require a person, not just how many messages the bot sends.
- Response latency and cost: measure provider latency, tokens, hosting and channel fees using real pilot traffic.
- Reliability: prove recovery after app restart, model timeout and temporary platform failure.

A subscription model is plausible, but set prices from measured per-shop usage and support cost. Do not choose fixed margins based on outdated provider or messaging pricing. Start with a small controlled pilot before adding subscriptions and more channels.

## 11. Current delivery and next milestone

Delivered: runnable source, customer simulator, seller terminal controls, encrypted local data, deterministic order workflow, optional AI search adapter, Messenger adapter, dry-run inbox/outbox, and automated verification. No real Page or paid AI account was used during development.

Next milestone: a small seller dashboard and a live Messenger test on an authorized Page. The dashboard should improve usability without changing the tested backend rules. The commercial milestone follows only after stronger identity/access controls, managed infrastructure, operational procedures and independent review are in place.

## Official references

Checked 9 December 2026. Provider documentation can change; check it again when connecting an account.

1. Meta Messenger Quick Start: https://developers.facebook.com/documentation/business-messaging/messenger-platform/getting-started/quick-start
2. Meta Messenger and Instagram messaging policy: https://developers.facebook.com/documentation/business-messaging/messenger-platform/policy
3. Meta Messenger Webhooks: https://developers.facebook.com/documentation/business-messaging/messenger-platform/webhooks
4. OWASP Prompt Injection: https://genai.owasp.org/llmrisk/llm01-prompt-injection/
5. OWASP Multi-Tenant Security: https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html
6. Claude Messages API: https://platform.claude.com/docs/en/api/messages/create
7. Node.js 24 SQLite API: https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html

The original uploaded proposal is the source for the startup purpose and academic constraints; the architecture, implementation and risk priorities in this plan are engineering recommendations.
