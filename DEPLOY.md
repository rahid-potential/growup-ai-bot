# Put GrowUp AI online: Supabase (database) + Railway (app)

The whole app (website, seller portal, admin console, bot and Messenger webhook) runs as **one Railway service**.
Its data lives in a **Supabase Postgres** database. The tables are created automatically on the first start.

You need: the GitHub repository, a Supabase account and a Railway account. It takes about 15 minutes.

---

## 1. Create the Supabase database

1. Go to <https://supabase.com> → **New project**.
2. Choose a name (e.g. `growup-ai`) and a strong **database password**. Save the password somewhere private.
3. Region: **Southeast Asia (Singapore)**, the closest to Bangladesh.
4. When the project is ready, click **Connect** (top of the dashboard).
5. Copy the **Session pooler** connection string. It looks like:

   ```
   postgresql://postgres.abcdefghijklmnop:[YOUR-PASSWORD]@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres
   ```

   Replace `[YOUR-PASSWORD]` with your database password. This full line is your `DATABASE_URL`.

   - Use the **Session pooler** (port **5432**). The app refuses the *Transaction pooler* (port 6543).
   - Don't use the *Direct connection*. It is IPv6-only, and Railway may not reach it.

You don't need to create any tables. On first start the app creates them in a private schema called **`growup`**,
not `public`, with row-level security turned on. Supabase's public REST API therefore cannot read them.
To look at the data: **Table Editor** → schema selector → `growup`. Customer details and messages are encrypted.

## 2. Create the Railway service

1. Go to <https://railway.com> → **New Project** → **Deploy from GitHub repo**.
2. Allow Railway to access GitHub and pick **`rahid-potential/growup-ai-bot`**.
3. The first deploy will fail with "set ADMIN_EMAIL…" or "DATA_KEY…" messages. That is expected: the variables come next.
4. Open the service → **Settings** → **Networking** → **Generate Domain**. You get an address like
   `https://growup-ai-bot-production.up.railway.app`.
5. **Settings** → **Region**: choose a region close to Singapore (where the database is), for faster replies.

## 3. Add the variables

Service → **Variables** → **Raw Editor**, paste and fill in:

```
NODE_ENV=production
DATABASE_URL=postgresql://postgres.xxxx:YOUR-PASSWORD@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres
DATA_KEY=
ADMIN_EMAIL=you@example.com
ADMIN_PASSWORD=
AI_ENABLED=false
ANTHROPIC_MODEL=claude-haiku-5-5
PAYMENT_BKASH_NUMBER=
PAYMENT_NAGAD_NUMBER=
```

- **DATA_KEY**: generate a new one on your computer and paste it:
  ```
  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  ```
  **Back it up privately**, for example in a password manager. If it is lost, the encrypted data in the database can't be read.
  Don't reuse the key from your local `.env`.
- **ADMIN_PASSWORD**: 12 or more characters. It's used only once, to create the admin account.
- **Claude replies (optional):** set `AI_ENABLED=true` and `ANTHROPIC_API_KEY=` (your key from console.anthropic.com).
- `PORT` is set by Railway automatically. `PUBLIC_URL` is only needed for a custom domain, for example
  `PUBLIC_URL=https://shop.example.com`.

Save. Railway redeploys. In **Deployments → View logs** you should see:

```
Admin account created for you@example.com. You can now remove ADMIN_PASSWORD from the variables.
GrowUp AI portal listening on port 8080 (https://….up.railway.app), database: postgres
```

Then **delete the `ADMIN_PASSWORD` variable**. The account is already saved in the database.

## 4. Use it

- Open your Railway address. Sign in with the admin email/password.
- Sellers click **Start free** to create their own shop account.
- Health check: `https://<your-domain>/healthz` → `{"status":"ok"}`. Railway also uses this path.

## Updating

Push to GitHub (`git push`). Railway rebuilds and redeploys automatically. The database and its data stay.

## Facebook Messenger (optional)

Webhook URL for the Meta app: `https://<your-domain>/webhooks/messenger`. Add the `MESSENGER_*` variables
(see `.env.example` and `docs/MESSENGER.md`). `MESSENGER_TENANT_ID` is the seller's shop ID; the admin
console's seller list shows it.

## Problems?

| Log message | Fix |
|---|---|
| `DATA_KEY must be a base64-encoded random 32-byte key` | Generate DATA_KEY with the command above. Paste it without quotes or spaces. |
| `DATA_KEY does not match this database` | The database was first started with a different key. Use the original key. |
| `transaction pooler (port 6543)` | Copy the **Session pooler** string (port 5432) instead. |
| `password authentication failed` | Wrong database password in DATABASE_URL. Reset it in Supabase → Database settings. |
| `Set PUBLIC_URL…` | Generate a Railway domain, or set PUBLIC_URL to your https address. |
| `First start: set ADMIN_EMAIL and ADMIN_PASSWORD` | Add both variables. The password needs 12+ characters. |
| Page says `Unknown host` | You are using an address other than the generated domain / PUBLIC_URL. |

Notes:
- Supabase's free plan pauses a project after a period of inactivity. Open the Supabase dashboard to resume it.
- Railway charges for usage after its trial. Check both providers' current pricing.
- The connection to Supabase is always encrypted (TLS). To also verify Supabase's certificate, download it
  (Supabase → Database settings → SSL configuration) and paste its text into `DATABASE_CA_CERT`.
