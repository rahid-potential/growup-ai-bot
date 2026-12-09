# Verification report

Date: 9 December 2026. Runtime used: Node.js 24.22.3. Package: GrowUp AI Bot prototype 0.1.0.

## Result

**39 automated tests passed:** 15 HTTP/API/security tests, 16 conversation/AI-adapter tests, and 8 Messenger-adapter tests. The independent local demonstration also completed a full customer-to-seller flow. All provider calls in tests were mocked; no real Facebook messages, model requests, payments, courier bookings or customer notifications were sent.

## Tested boundaries

| Area | Verified behavior |
|---|---|
| Seller authorization | Missing/wrong credentials denied; forged tenant fields rejected; another shop cannot read or act on an order |
| Customer authorization | Separate conversation tokens; customers cannot see another conversation's orders/messages |
| Revocation | New, queued and in-flight customer turns using a revoked token are denied before committing messages or orders |
| Replay/idempotency | Same message ID/content returns original result; conflicting content is 409; repeated seller approval has one stock effect |
| Inventory | Parallel acceptance of two requests for the final unit cannot produce negative stock |
| Pricing | Server uses integer money; changed quote requires another customer confirmation |
| Order evidence | Name, variant, price and total snapshots remain stable after catalogue edits |
| Human handoff | Automation remains paused until a seller resumes it; customer commands cannot resume the bot |
| Input controls | Unsupported keys, oversized/malformed JSON, invalid money, origin and rate violations handled |
| Encryption | Stored data files do not contain tested plaintext contacts or their unkeyed message fingerprints |
| AI boundary | Provider errors fall back; output limited to known SKUs; raw model text and unauthorized pricing do not execute |
| Reply size | Catalogue/search lists remain within the bounded Messenger text budget while preserving complete listed items |
| Messenger intake | Verification challenge, raw signature, Page mapping, malformed events and echo filtering |
| Persistent Messenger replay | Duplicate delivery after reopening the database does not duplicate a reply/order |
| Failed or delayed events | Seller-scoped inbox exposes failures; older-timestamp events are held for review and do not advance checkout |
| Outbound helper | Fixed HTTPS destination, explicit API version, timeout, no redirects or automatic retries; tests use fake HTTP |

## Full demonstration

The test shop offers a black medium T-shirt at BDT 650 and delivery at BDT 60. A fictional customer asks in Banglish, chooses the SKU, enters fictional details, reviews BDT 710 and submits a request. The seller accepts. Stock changes from 3 to 2 and stays 2 after repeated acceptance. Another seller receives 404 for the order. A human handoff pauses the bot and a local seller response appears in the customer history.

## Not verified or not implemented

- Actual Facebook Page credentials, subscriptions, public App Review approval, live sends, and real-provider outage recovery.
- Live Anthropic authentication/model compatibility, Banglish quality on a representative customer dataset, provider latency and actual cost.
- A browser seller dashboard, self-service seller registration, MFA, staff roles and account recovery.
- Production hosting, independent penetration testing, distributed rate limits, large-catalogue search, load capacity, backup restoration and incident operations.
- Courier integration, payment collection, automated refunds, external website stock synchronisation, subscriptions and CSV import.
- Complete privacy/retention/deletion workflows or a comprehensive personal-data detector for arbitrary free-text queries.
- Chronological reordering of late provider events; they are visible for seller review instead. Uncertain outbound sends also need review.

These passing tests provide evidence for the stated local behaviors. They are not a security certification or a guarantee about a future deployed system.

## Reproduce

```bash
npm test
npm run demo
```

For interactive testing, run `npm run setup`, start with `npm run core`, then use `npm run chat` and the seller commands described in the README. Keep generated credentials and data outside any submitted source archive.
