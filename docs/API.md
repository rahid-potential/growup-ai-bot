# Local API guide

Base URL: `http://127.0.0.1:3000`. All API responses are JSON. Mutations require `Content-Type: application/json`. Credentials use `Authorization: Bearer TOKEN` and must never appear in query strings. HTTP is permitted here only because this prototype binds locally; live deployment needs HTTPS and production hardening.

The seller token is created by setup and kept in the private local credentials file. A conversation token is returned when the seller creates a customer simulator conversation. They are different credentials and cannot substitute for each other. Customer tokens expire after 24 hours; seller credentials are local developer credentials and require a production login replacement.

| Method/path | Credential | Request/response |
|---|---|---|
| GET `/health` | None, local host | Status and configured mode |
| GET `/api/products` | Seller | `{products: [...]}` |
| POST `/api/products` | Seller | Upsert `{sku,name,variant,price_minor,stock,keywords}`; a deleted SKU added again comes back available |
| DELETE `/api/products/:sku` | Seller | Delete a product and its picture. A product with past orders is hidden instead of erased, so its orders keep their details |
| POST `/api/products/:sku/availability` | Seller | `{available:true}` or `{available:false}`. An unavailable product is listed as "Unavailable" and cannot be ordered, even with stock |
| GET `/api/bot/replies` | Seller | `{defaults, replies}`: the built-in reply texts and the seller's own versions |
| POST `/api/bot/replies` | Seller | `{key, en?, bn?}`; an empty text returns that language to the default. Keys: `greeting`, `thanks`, `delivery`, `payment`, `human`, `unavailable`, `not_found` |
| GET `/api/bot/rules` | Seller | `{rules:[{id,keywords,reply}]}`: the seller's keyword replies, newest first (a new shop starts with five example rules) |
| POST `/api/bot/rules` | Seller | `{keywords:[...], reply}` creates a rule (max 50); add `id` to edit one. 1–10 keywords, reply up to 1000 characters |
| DELETE `/api/bot/rules/:id` | Seller | Delete a keyword reply |
| POST `/api/conversations` | Seller | `{language:"en"}` or `{language:"bn"}`; returns conversation ID/token |
| GET `/api/conversations` | Seller | Shop's conversations and handoff states |
| POST `/api/chat` | Conversation | `{message_id:"unique-id-at-least-8-chars",text:"..."}` |
| GET `/api/messages` | Conversation | This customer's message history |
| GET `/api/orders` | Seller | Shop's order requests and customer details |
| POST `/api/orders/:id/confirm` | Seller | `{}`; accept and deduct available stock atomically |
| POST `/api/orders/:id/reject` | Seller | `{}`; reject a pending request |
| GET `/api/conversations/:id/messages` | Seller | Authorized conversation history |
| POST `/api/conversations/:id/reply` | Seller | `{text:"..."}`; record local reply while handed off |
| POST `/api/conversations/:id/resume` | Seller | `{}`; clear draft and resume bot |
| POST `/api/conversations/:id/revoke` | Seller | `{}`; revoke a local customer token |
| GET `/api/messenger/outbox` | Seller | Authorized reply previews and send states |
| GET `/api/messenger/inbox` | Seller | Authorized incoming events, including failures requiring review |
| GET `/webhooks/messenger` | Verification token | Meta verification challenge only |
| POST `/webhooks/messenger` | Valid raw-body signature | Valid events committed to durable inbox, then HTTP 200 |

Tenant IDs are never accepted as authority in API payloads. A supplied unexpected key is rejected. Every seller object lookup includes the authenticated seller's identity. A customer sees only the orders and messages attached to its conversation.

`message_id` is scoped to the conversation. Repeat the same ID and exact text to retrieve the original response. Reusing the same ID with different content returns 409. Keep the ID stable when retrying an uncertain request. A newly generated ID is a new customer message.

Reply texts and keyword replies may use `{shop}` (shop name) and `{delivery_fee}` (delivery charge); the unavailable reply may also use `{product}`, and the `ask_product` reply `{products}` (up to six available product names). A keyword matches whole words or phrases in a browsing customer's message, before any built-in reply and without calling the AI. Keyword replies never run during checkout.

When the platform has an AI provider and the seller has the AI moderator on, a browsing customer's free text is answered by the AI moderator, which works only through checked tools (see PORTAL_README.md, "AI moderator"); commands starting with `/` always go to the rule bot. The response to `/api/chat` is `{reply, state, handoff, order_id?}`. `state` is a stage name, not customer details. When a human has control, subsequent bot replies are `null`; incoming customer messages are still recorded.

Errors have the form `{error:"..."}`. Codes: 400 invalid input, 401 credentials/signature, 403 browser origin/nonlocal host, 404 unavailable/scoped object, 409 conflicting action/replay/stock, 413 oversized body, 415 wrong media type, 429 limits, 503 Messenger not configured, 500 generic internal error. Error payloads do not contain stack traces, tokens or provider responses.

The API has no CORS support or public browser session issuer. The simulator creates sessions through a trusted local seller credential. Do not put seller credentials in a customer browser. A real customer widget would require a separate secure session-issuance design.
