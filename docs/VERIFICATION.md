# Verification report

Date: 25 December 2026. Runtime used: Node.js 22.23.3. Package: GrowUp AI Bot prototype 0.1.0.

## Result

**101 automated tests passed:**

| Test file | Tests | What it covers |
|---|---|---|
| `test/api.test.mjs` | 31 | Core HTTP API, authorization, replay, stock, pricing, encryption, rate limits |
| `test/engine.test.mjs` | 26 | Rule-based conversation, checkout and CSV import |
| `test/portal.test.mjs` | 16 | Seller portal, admin console, Facebook Page connection, plans, inquiries, captcha, offers, bot switch |
| `test/agent.test.mjs` | 14 | AI moderator tools, reply guard, masking, provider failover |
| `test/messenger.test.mjs` | 8 | Messenger webhook intake and replies |
| `test/offers.test.mjs` | 5 | Offer maths and offers in both bots |
| `test/postgres.test.mjs` | 1 | Schema upgrade on Postgres |

All provider calls in tests were mocked: no real Facebook messages, AI requests, emails, captcha checks or payments were sent. Tests run on an in-memory database (PGlite), never the production database.

## Tested boundaries

| Area | Verified behavior |
|---|---|
| Seller authorization | Missing or wrong credentials denied; forged tenant fields rejected; another shop cannot read or act on an order, offer or chat |
| Customer authorization | Separate conversation tokens; customers cannot see another conversation's orders or messages |
| Revocation | New, queued and in-flight customer turns using a revoked token are denied before committing messages or orders |
| Replay/idempotency | Same message ID and content returns the original result; conflicting content is 409; repeated seller approval has one stock effect |
| Inventory | Parallel acceptance of two requests for the final unit cannot produce negative stock |
| Pricing | Server uses integer money; a changed price, delivery fee or offer requires another customer confirmation |
| Offers | Percent, taka and free-delivery offers, minimum order, chosen products, start/end time, coupon codes; one offer per order (the best); the database recomputes the offer and refuses a forged or expired discount |
| AI moderator | Every effect goes through checked tools; an order needs a code-made summary and the customer's explicit yes; replies with unknown prices, invented offers, links or "confirmed" claims are blocked; phones and emails are masked before reaching the provider; a failed provider falls over to the next, then to the rule-based bot |
| Order evidence | Name, variant, price, offer and total snapshots remain stable after catalogue edits |
| Human handoff | Automation stays paused until the seller resumes it; customer commands cannot resume the bot; the seller can take over one chat |
| Bot switch | With bot replies off, no automatic reply is sent for that shop only, and messages are still saved |
| Website inquiries | Validation, hidden spam field, encrypted storage, admin-only access, reply emailed with the support address as reply-to, rate limit |
| Captcha | With Turnstile keys set, sign-up, password reset and the contact form need a token Cloudflare accepts; an unreachable Cloudflare refuses the request |
| Accounts | Sign-up limit per address, password change, email change, password reset by emailed code |
| Input controls | Unsupported keys, oversized or malformed JSON, invalid money, origin and rate violations handled |
| Encryption | Stored data does not contain tested plaintext contacts, inquiry text or AI keys |
| Messenger intake | Verification challenge, raw signature, Page mapping, malformed events and echo filtering |
| Persistent Messenger replay | Duplicate delivery after reopening the database does not duplicate a reply or order |
| Legal pages | Privacy Policy, Terms and Data Deletion are served without signing in and show the support email |

## Full demonstration

The test shop offers a black medium T-shirt at BDT 650 and delivery at BDT 60. A fictional customer asks in Banglish, chooses the SKU, enters fictional details, reviews BDT 710 and submits a request. The seller accepts. Stock changes from 3 to 2 and stays 2 after repeated acceptance. Another seller receives 404 for the order. A human handoff pauses the bot and a local seller response appears in the customer history.

Browser checks on a local portal (Playwright, desktop and phone sizes) covered the contact form and admin Inquiries, the captcha with Cloudflare's test keys, the Offers page, and the bot switch and Take over.

## Not verified

- A real Facebook Page end to end: a seller connecting a live Page and customers chatting through it. Meta App Review and Business Verification are not done yet.
- Real email delivery through Gmail SMTP (password reset codes, inquiry replies).
- The captcha with the production keys in a real browser on the live site.
- Banglish reply quality of each AI provider on real customer messages, provider latency and cost.
- Independent penetration testing, distributed rate limits (limits are per server instance), load capacity, backup restoration and incident operations.
- Courier integration, online payment collection and automated refunds.

These passing tests provide evidence for the stated local behaviors. They are not a security certification or a guarantee about the deployed system.

## Reproduce

```bash
npm test
npm run demo
```

Before running tests, make sure `DATABASE_URL` in `.env` is empty, so the tests use the in-memory database and not production.
