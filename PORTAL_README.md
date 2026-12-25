# GrowUp AI V1 — full-stack MVP

To put it online (Supabase database + Vercel hosting), follow **[DEPLOY.md](DEPLOY.md)**.

Runs locally with Node.js 22.16 or newer. From the project folder:

```bash
npm install        # once: installs dependencies (Anthropic SDK, Postgres driver, embedded Postgres)
npm run setup      # once: creates .env, a private local database and a demo shop
npm run portal     # then open http://127.0.0.1:3100
```

Locally the database is an embedded Postgres (PGlite) in `data/pglite`, so no database server is needed. Set `DATABASE_URL` in `.env` to use Supabase instead. The first portal launch writes random seller and administrator passwords to `data/portal-login.txt`. Do not share that file. If setup was already run but the login file or `.local-credentials.json` is missing, the portal creates a fresh demo shop and new logins instead of failing. `npm test` runs the 57 automated tests. Signed-in users change their own password and sign-in email under **Settings**.

Opening the portal shows the public landing page (English/বাংলা switch, features, pricing, FAQ). "Sign in" and "Start free" lead to the account forms.

## Product pictures
Products → **Edit** → **Product picture**: upload one JPG, PNG or WebP image (max 1 MB) per product, or remove it. The file's real content is checked, so renamed files and SVGs are rejected. Pictures are stored in the local database and appear as thumbnails in the product list and as picture cards under bot replies in the Bot playground. Sending pictures to Messenger needs a public HTTPS image URL and is future work; Messenger replies stay text-only.

Customers never see stock counts. Replies show the price, plus "Out of stock" when an item has none, or "Unavailable" when the seller switched it off. If a customer asks for more than is available, the bot asks for a smaller quantity without revealing the number. Sellers still see exact stock in the portal.

## Plans and payments
A new database starts with these plans:

| Plan | Price | AI replies / month |
|---|---|---|
| Free | ৳0 | 100 |
| Basic | ৳499 / 30 days | 1,500 |
| Pro | ৳1,499 / 30 days | 6,000 |

Catalogue (rule-based) replies are unlimited on every plan.

**Changing plans (platform admin):** Admin console → **Plans**.
- **Change** a plan: name, price, days per payment, AI replies per month and features, with a **Starts on** date. Today means right away; a later date starts at midnight Bangladesh time. A scheduled change can be cancelled until it starts, and sellers see it coming on their Subscription page ("From 1 Jan 2027: ৳599/month").
- **Add a new plan** with its own price and length (for example ৳2,999 for 90 days).
- **Settings**: its place in the list, the "Most popular" badge, and whether it is for sale. A plan that is not for sale cannot be bought, but sellers already on it keep it until it ends.
- The price and days apply to payments made from the start date; time already paid for is not changed. The AI reply limit and features apply to everyone on the plan from the start date. The Free plan always costs nothing.
- A payment sent just before a price change still counts: for 24 hours the old price is also accepted. Each payment keeps its own price and number of days.

**Seller upgrade flow (manual payment):** Subscription page → choose a plan → choose a payment method (bKash, Nagad, Rocket, a bank, …) → the method's details and the admin's note appear → send the amount → enter the number or account paid from and the transaction ID / bank reference → status "pending" until the admin verifies it. Renewing the current plan adds the plan's days to its end date. When a paid plan expires the shop falls back to Free; the bot keeps working. When the monthly AI allowance is used up, customers get catalogue replies and the dashboard suggests upgrading.

The payment methods sellers see are managed by the admin (below). The older `PAYMENT_BKASH_NUMBER` / `PAYMENT_NAGAD_NUMBER` settings, if set, become bKash/Nagad methods once on first start.

**Forgot password:** on the sign-in page, *Forgot password?* → enter the full email → if that email has an account, a 6-digit code is emailed to it (the page says the same thing either way, so it cannot be used to find accounts) → enter the code → create a new password. The code works for 10 minutes and once; five wrong codes end it; a new code can be asked for after a minute. Changing the password signs the account out on every device. Email goes through Gmail SMTP: set `SMTP_USER` and `SMTP_PASS` (a Google app password) in `.env`. Without them, a local computer prints the code in the terminal.

## Facebook Messenger: each seller connects their own Page
**Channels → Connect Facebook Page**: the seller logs in on Facebook's own page, allows GrowUp AI to manage the Page's messages, and chooses the Page. From then on the bot answers that Page's Messenger messages (in `dry-run` mode the replies are only saved and shown under *Recent activity*; `MESSENGER_MODE=live` sends them). **Disconnect** removes the connection at any time.

How it is kept safe:
- The seller's Facebook password never reaches GrowUp AI; the login happens on facebook.com. The short-lived Facebook user token is used once on the server and not stored.
- The Page access token is stored encrypted (AES-GCM with `DATA_KEY`) and never sent to the browser.
- The login is bound to the seller who started it: a one-time `state` plus a short-lived browser cookie, so a link sent by someone else cannot attach a Page to the wrong shop.
- Each Page can belong to only one shop. Incoming webhooks are checked with the app secret signature and routed by Page ID; messages for a Page nobody has connected are ignored.
- Graph calls use a fixed origin, a timeout, `appsecret_proof`, and error messages that never contain tokens.
- The admin **Messenger** page lists every connected Page and can disconnect one.

**Test Messenger (no Facebook needed):** on the Channels page, write as a customer. The message goes through the same Messenger pipeline (webhook format, inbox, bot, reply) and the reply shows in the chat and under Recent activity with a `test` label. Test replies are never sent to Facebook.

**Privacy Policy, Terms and Data Deletion pages:** `/privacy`, `/terms` and `/data-deletion` are public pages linked from the landing page footer. The contact address comes from Admin → **Settings → Support email** (or, if that is empty, the `SUPPORT_EMAIL` server setting). Use these URLs in the Meta app (App settings → Basic). Deletion requests by email must be handled within 30 days, as the pages promise.

Facebook requires its own approval before people outside the Meta app's roles can connect: until App Review (`pages_messaging`, `pages_manage_metadata`, `pages_show_list`) and Business Verification are done, only accounts added as app admins/developers/testers can connect. See `docs/MESSENGER.md`.

## Website inquiries
The landing page has a **Contact** section (name, email, message). Messages arrive in Admin → **Inquiries** (New / Replied / Closed); the Overview shows how many are new. The admin writes a reply and it is emailed to the sender through the same Gmail SMTP settings as password reset (`SMTP_USER`, `SMTP_PASS`), with the support email as the reply-to address. A reply is saved only after the email was sent.

Inquiries are stored encrypted. Spam limits: 10 requests per hour from one address, a hidden field that only bots fill in (they get the same answer, nothing is saved), length limits, and no more than 1,000 unanswered messages at a time.

**"I am human" check.** When `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` (Cloudflare Turnstile) are set, sign-up, Forgot password and the contact form show a Cloudflare check, and the server asks Cloudflare to confirm each token before doing anything. If Cloudflare cannot be reached the request is refused, not let through. Signing in has no check. Separately, one address can create at most 10 accounts an hour.

## Admin console
Sign in with the admin account from `data/portal-login.txt`.
- **Overview:** seller count, active paid plans, pending payments, revenue this month, plan mix.
- **Messenger:** whether the Facebook app is set up, the webhook and login addresses to paste into the Meta dashboard, and every seller's connected Page (with Disconnect).
- **Payment methods:** add mobile banking (bKash, Nagad, Rocket, Upay or any other name: number, optional account name) or bank accounts (bank name, account name, account number, branch, district). Each method has an optional note that sellers see as a special payment note, and a *Show to sellers* switch. Editing or deleting a method does not change payments already submitted.
- **Payments:** pending / approved / rejected tabs. Check each transaction ID in your mobile banking or bank account, then Approve (the plan starts immediately) or Reject with a reason the seller sees.
- **Sellers → Manage:** set any plan for 1–366 days; suspend with a reason (the seller is signed out, cannot sign in, their API calls and bot replies stop) or reactivate; rotate the seller's API token (the seller never sees it; the portal stores the new one encrypted); reset the seller's password (the new password is shown once).

Every admin action is recorded in the core audit log. Automatic payment gateways (SSLCommerz, bKash PGW) need a registered merchant account and are future work.

## AI moderator (Claude, ChatGPT, Gemini or Groq)
Without an AI key the bot still works on catalogue rules and commands. With a key, an AI moderator chats with customers in their own words (English, Bangla or Banglish), suggests products and takes the whole order in conversation.

**Adding keys (platform admin):** Admin console → **AI providers**. Each of Claude (Anthropic), ChatGPT (OpenAI), Gemini (Google) and Groq has a card:
- paste the API key (it is stored encrypted and never shown again, only "Saved ••••last4")
- type the model name (Claude uses `claude-haiku-5-5` if left empty; ChatGPT, Gemini and Groq need the model name from the provider. For Groq, pick a model that supports tool use at console.groq.com)
- pick its order and tick **Use this provider**, then **Save** and **Check key**

If the first provider fails, the next one is tried. If all fail, or the shop's monthly AI allowance is used up, the rule-based bot answers. The older `.env` setting (`AI_ENABLED=true`, `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`) still works while no provider is saved in the admin page.

**Seller control:** Seller → **AI settings** turns the moderator on or off for that shop and holds optional notes for the AI (tone, delivery times, exchange policy). Prices never go in the notes.

**How orders stay safe ("the AI talks, the code decides"):**
- The AI can only act through tools our code checks against the database: search products, set the cart (real SKU, 1 to 20 items, in stock, database price), save customer details (validated), show the order summary, place the order, cancel, hand off to the seller.
- The order summary is written by the code, with database prices, delivery and total. An order is placed only when the customer's very next message is a plain "yes" (yes / haa / ji / confirm / হ্যাঁ …), and nothing changed since the summary. The order still waits for the seller's approval.
- Every AI reply is checked before it is sent: amounts not from the database, discount/free/refund promises, "order confirmed" claims, links and emails are blocked. Bargaining, complaints and changes to a sent order are handed to the seller.
- Phone numbers and emails are replaced with placeholders such as `[PHONE_1]` before anything goes to the AI service; names and addresses are sent because the AI collects them. Customer messages and seller notes are treated as data, not instructions.

Try it in **Channels → Test Messenger** or the Bot playground; no Facebook Page is needed.

When the AI is off, the rule bot still answers "ami ekta product khujchilam" with "Which product are you looking for? We have: …" (the editable `ask_product` reply).

## Turning the bot off
**AI settings → Bot replies** turns off every automatic reply for the shop, AI and rule-based alike. Customers' messages are still saved and appear in Live inbox; the seller answers them from the Facebook Page inbox. While it is off, a banner on every seller page says so, with a button to turn it back on. The "AI moderator" switch below it only chooses between AI and rule-based replies.

To answer one customer personally, open the chat in **Live inbox** and press **Take over this chat**: the bot stays quiet in that chat only, until **Resume bot**.

## Offers (discounts, coupon codes, free delivery)
Sellers open **Offers** to run a discount: a percent off each item, taka off each item, or free delivery, on all products or chosen ones, with an optional minimum order, a start and end time (Dhaka time) and an optional coupon code. Offers start and stop on their own.

- Without a code, every customer gets the offer. Catalogue lists show `BDT 650.00 → BDT 585.00 (Eid Offer)`, and a customer who asks about offers ("offer ache?") is told about the running ones.
- With a code, only customers who give it get the offer: in chat to the AI, or with `/code EID10` (or `/buy SKU 2 EID10`). The bot never tells anyone a code.
- One offer per order: the one that saves the customer the most. The order summary shows it as its own line, and the seller's Orders page shows the offer and the amount off.

**Who works out the price.** All offer maths is in `src/offers.mjs`. The AI moderator only sees the results of its tools (`get_offers`, `apply_coupon`, the offer price in product search and the cart). It may use words like "offer" or "discount" only when a tool result in that turn showed a real offer, and every amount it writes must still come from a tool. When the order is saved, the database works out the offer again from the seller's saved offers; if the discount does not match (for example, the offer ended or was turned off), nothing is ordered and the customer is shown the new total. Bargaining for a lower price is still passed to the seller.

## Product status and delete
Products → **Mark unavailable / Mark available** sets the Status column. An unavailable product is shown to customers as "Unavailable" and `/buy` answers that it is not available right now, even when it still has stock; a customer already in checkout cannot submit it. Claude also treats it as not available.

Products → **Delete** (asks for confirmation) removes a product and its picture. If the product already has orders, it is hidden from the seller and the bot instead, so those orders keep their product details. Adding the same SKU again brings it back as an available product.

## Bot replies (seller wording and keyword replies)
Menu → **Bot replies**.
- **Keyword replies:** "when a customer's message contains one of these keywords, send this reply", for example keywords `return, ferot, ফেরত` → "You can return an item within 3 days." Keywords match whole words or phrases in English, Bangla or Banglish. They are checked before every other reply and never call the AI, and they do not run during checkout. When two keyword replies match, the newest one is used. Up to 50 per seller.
  Every shop starts with five example keyword replies (return/exchange, delivery time, discount/offer, shop location, contact), defined in `DEFAULT_RULES` in `src/engine.mjs`. Their keywords never appear in product questions. Sellers should check them, especially the delivery time, and edit or delete them; deleted examples do not come back.
- **Standard replies:** rewrite the greeting, thank-you, delivery charge, payment/COD, `/human`, product unavailable, product not found and "which product are you looking for?" (`ask_product`) replies in English and Bangla. Leave a box empty to use the default. `{shop}`, `{delivery_fee}` , `{product}` and `{products}` are filled in by the bot, so the delivery charge still comes from the database.

Each seller's replies and keyword rules are separate from other sellers'.

## CSV product import
Products → **Import CSV**. Columns: `sku,name,variant,price,stock,keywords`. Price is in BDT (`650` or `650.50`); keywords are separated by `;`. Up to 200 rows, 250 KB. Any bad row cancels the whole import and the portal lists each bad row with its line number. Existing SKUs are updated. Example: `docs/sample-products.csv`.

## Walkthrough
Sign in as seller, open Products, import `docs/sample-products.csv` or add/edit a variant, open Bot playground, start an English or Bangla conversation, ask a question such as `kalo tshirt ache?`, enter `/catalog`, `/buy TSHIRT-BLK-M 1`, then fictional name, phone, address and `/confirm`. Open Orders and accept the request. Inventory is updated transactionally. Use `/human` in a conversation to test seller replies and resume in Live inbox. Register a separate seller to test isolation. Sign out and use admin credentials to view the account directory.

## Boundaries
A functional MVP, not a hardened commercial SaaS. Stack: vanilla JS/CSS, Node HTTP and PostgreSQL (Supabase online, embedded PGlite locally). Online it runs as one Vercel serverless function (or one always-on Node server) behind HTTPS with Secure/HttpOnly/SameSite=Strict cookies, host and origin checks, login rate limits, encrypted customer data and private-schema tables with row-level security. Not included: automatic payment-gateway billing, Messenger image attachments, email verification, MFA, monitoring/alerting, or database backups beyond what Supabase provides. Rate limits are kept per process/instance, so they are weaker on serverless hosting. Dashboard metrics come from bounded API lists, not full historical analytics. Before a commercial launch: independent security and load testing, privacy/deletion workflows, Meta app review, and backup/restore drills.
