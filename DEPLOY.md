# Put GrowUp AI online: Supabase (database) + Vercel (app)

The whole app (website, seller portal, admin console, bot and Messenger webhook) runs as **one Vercel
serverless function** (`api/index.mjs`). The data lives in a **Supabase Postgres** database, and the
tables are created automatically on the first request. Railway or any always-on Node host also works:
see the end of this file.

## 1. Supabase database

1. <https://supabase.com> → **New project**. Choose a strong database password and the **Southeast Asia (Singapore)** region.
2. **Connect** → copy the **Session pooler** string (port **5432**) and replace `[YOUR-PASSWORD]`:
   ```
   postgresql://postgres.abcdefghijklmnop:YOUR-PASSWORD@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres
   ```
   The app refuses the Transaction pooler (port 6543). The Direct connection is IPv6-only, so don't use it either.

The tables go in a private schema, **`growup`**, with row-level security on. Supabase's public REST API therefore
cannot read them. To view them: Table Editor → schema `growup`. Customer details and messages are encrypted.

## 2. Vercel project

From the project folder (Vercel CLI):

```bash
vercel login
vercel link --yes --project growup-ai-bot
```

Add the variables to the **production** environment (`vercel env add NAME production`; each command asks for the value):

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | the Supabase Session pooler string |
| `DATABASE_POOL_MAX` | `2`. Each warm function instance keeps at most 2 connections. |
| `DATA_KEY` | `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. **Back it up privately.** Without it the encrypted data can't be read. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Create the admin on the first request. Password: 12+ characters. Remove `ADMIN_PASSWORD` afterwards. |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Optional, recommended. Cloudflare Turnstile keys (free: Cloudflare dashboard → Turnstile → Add widget, mode Managed, hostname of the site). With both set, sign-up, Forgot password and the contact form show an "I am human" check that the server confirms with Cloudflare. Without them the check is off. |
| `SUPPORT_EMAIL` | Optional. Public contact address for the Privacy Policy, Terms and Data Deletion pages and the contact section, used only if Admin → Settings → Support email is empty. |
| `AI_ENABLED`, `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | Optional, older way. Prefer adding Claude, ChatGPT or Gemini keys after deploy in Admin → AI providers (stored encrypted in the database). These env values are used only while no provider is saved there. |
| `SMTP_USER`, `SMTP_PASS` | For **Forgot password**: the Gmail address that sends the 6-digit code, and a Google app password for it (needs 2-Step Verification; Google Account → Security → App passwords). Without them, password reset by email is off online. |
| `MAIL_FROM` | Optional sender line, e.g. `GrowUp AI <yourname@gmail.com>`. |
| `PAYMENT_BKASH_NUMBER`, `PAYMENT_NAGAD_NUMBER` | Optional, old setting: on first start they become bKash/Nagad payment methods. Manage methods in the admin **Payment methods** page instead. |

Deploy:

```bash
vercel deploy --prod
```

Open `https://<project>.vercel.app`. The site address comes from Vercel's `VERCEL_PROJECT_PRODUCTION_URL`. For a
custom domain, also set `PUBLIC_URL=https://your-domain`.
Health check: `https://<project>.vercel.app/healthz` → `{"status":"ok"}`.

Notes for Vercel:
- `vercel.json` runs the function in **Tokyo (`hnd1`)**, next to this project's Supabase database (change `regions` if your database is elsewhere, e.g. `sin1` for Singapore). Every page and API request goes to
  the function. Nothing else in the project is published as a file.
- Only the production address is accepted. Preview deployment URLs answer `Unknown host`.
- Login rate limits are kept per function instance, so they are weaker than on a single always-on server.
- Messenger: set `MESSENGER_APP_ID`, `MESSENGER_APP_SECRET`, `MESSENGER_VERIFY_TOKEN`, `MESSENGER_GRAPH_VERSION` (and `MESSENGER_MODE=live` to send replies). Webhook URL: `https://<project>.vercel.app/webhooks/messenger`; Facebook Login redirect URI: `https://<project>.vercel.app/portal/messenger/callback`. Sellers then connect their own Pages from **Channels**. The admin **Messenger** page shows both addresses. See `docs/MESSENGER.md`.
- Free plans: Vercel Hobby is for non-commercial use. Supabase's free plan pauses an idle project; open the Supabase
  dashboard to resume it.

## Updating

Run `vercel deploy --prod` again. If you connect the GitHub repository in the Vercel dashboard, every `git push`
to `main` deploys instead. The database and its data stay.

## Problems?

| Message (Vercel → Project → Logs) | Fix |
|---|---|
| `DATA_KEY must be a base64-encoded random 32-byte key` | Generate DATA_KEY with the command above. Paste it with no quotes or spaces. |
| `DATA_KEY does not match this database` | The database was first used with another key. Set the original key. |
| `transaction pooler (port 6543)` | Use the **Session pooler** string (port 5432). |
| `password authentication failed` | Wrong database password in DATABASE_URL. |
| `First start: set ADMIN_EMAIL and ADMIN_PASSWORD` | Add both variables, then redeploy. |
| `Set DATABASE_URL` / `Set PUBLIC_URL` | Add the variable, then redeploy. |
| Page says `Unknown host` | Open the production address, not a preview URL. |
| `remaining connection slots` / timeouts | Lower `DATABASE_POOL_MAX` to `1`. |

## Alternative: Railway or another always-on host

`railway.json` is included. Set the same variables (no `DATABASE_POOL_MAX` needed). Railway's domain is
detected through `RAILWAY_PUBLIC_DOMAIN`. The start command is `npm start`, and the health check path is `/healthz`.
