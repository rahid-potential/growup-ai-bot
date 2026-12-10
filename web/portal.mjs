/**
 * GrowUp AI seller/admin portal: the request handler shared by
 *   - web/server.mjs   (local `npm run portal`, or any always-on host), and
 *   - api/index.mjs    (Vercel serverless function).
 * Serves the web app, keeps portal accounts + sessions, proxies seller actions to the
 * core bot API, and exposes subscription (manual bKash/Nagad TrxID) and admin controls.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { createApp } from '../src/server.mjs';
import { databaseConfig, isProduction, messengerConfig } from '../src/config.mjs';
import { createVault, hash, readBody, createLimiter } from '../src/security.mjs';
import { seedDemoShop } from '../src/demo.mjs';
import { publicPlans } from '../src/plans.mjs';
import { MAX_IMAGE_REQUEST_BYTES } from '../src/images.mjs';

const IMAGE_UPLOAD = /^\/api\/products\/[A-Z0-9_-]{1,40}\/image(?:\/delete)?$/;
const SESSION_MS = 8 * 3600 * 1000;
const ASSET_FILES = [['/', 'index.html', 'text/html; charset=utf-8'], ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ['/style.css', 'style.css', 'text/css; charset=utf-8']];

/** The public https origin in production: PUBLIC_URL, else the hosting platform's own domain. */
function productionOrigin(env) {
  const configured = env.PUBLIC_URL
    || (env.RAILWAY_PUBLIC_DOMAIN && `https://${env.RAILWAY_PUBLIC_DOMAIN}`)
    || (env.VERCEL_PROJECT_PRODUCTION_URL && `https://${env.VERCEL_PROJECT_PRODUCTION_URL}`) || '';
  let origin = null;
  try { origin = new URL(configured).origin; } catch { origin = null; }
  if (!origin || !origin.startsWith('https://')) throw new Error('Set PUBLIC_URL to the https:// address of this site.');
  return origin;
}

/**
 * Builds the portal. Throws a readable Error on bad configuration.
 * `database` overrides the configured database (tests use {} for an in-memory one).
 * @returns {Promise<{handler: Function, core: object, production: boolean, publicOrigin: string|null, port: number, close: Function}>}
 */
export async function createPortal(env = process.env, { database } = {}) {
  const production = isProduction(env);
  const vault = createVault(env.DATA_KEY);
  const publicOrigin = production ? productionOrigin(env) : null;
  if (production && !database && !env.DATABASE_URL) throw new Error('Set DATABASE_URL (Supabase Session pooler connection string).');
  const port = production ? Number(env.PORT || 8080) : Number(env.UI_PORT || 3100);
  const allowedHosts = production ? [new URL(publicOrigin).host] : [`localhost:${port}`, `127.0.0.1:${port}`];
  const COOKIE = production ? '__Host-growup' : 'growup';
  const cookieFlags = `HttpOnly; SameSite=Strict; Path=/${production ? '; Secure' : ''}`;
  const serverless = Boolean(env.VERCEL);

  // ---- Core bot API, reachable only from inside this process ----
  const core = await createApp({
    database: database ?? databaseConfig(env), dataKey: env.DATA_KEY, aiEnabled: env.AI_ENABLED === 'true',
    modelKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL, messenger: messengerConfig(env),
  });
  await new Promise(resolve => core.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${core.server.address().port}`;
  const store = core.store, db = store.db;

  // Merchant numbers shown to sellers on the payment form.
  const merchantNumber = value => (/^01[3-9]\d{8}$/.test(String(value || '')) ? value : null);
  const paymentNumbers = { bkash: merchantNumber(env.PAYMENT_BKASH_NUMBER), nagad: merchantNumber(env.PAYMENT_NAGAD_NUMBER) };

  const loginLimit = createLimiter(25);                       // per client IP per minute
  const accountLimit = createLimiter(10, 15 * 60 * 1000);     // per email per 15 minutes
  const randomHex = () => randomBytes(32).toString('hex');
  const newPassword = () => randomBytes(12).toString('base64url');
  const passwordHash = (password, salt) => scryptSync(password, salt, 64).toString('hex');

  async function addAccount(email, name, password, tenant, credential, role) {
    const salt = randomHex();
    await db.run('INSERT INTO portal_accounts(email,name,tenant,credential,salt,password,role) VALUES(?,?,?,?,?,?,?)',
      [email, name, tenant, credential ? vault.seal(credential, email) : '', salt, passwordHash(password, salt), role]);
  }

  // ---- First start: create the first accounts ----
  if (!await db.one('SELECT 1 AS x FROM portal_accounts LIMIT 1')) {
    if (production) {
      // Online: the admin comes from environment variables; sellers sign up themselves.
      const email = String(env.ADMIN_EMAIL || '').trim().toLowerCase(), password = String(env.ADMIN_PASSWORD || '');
      if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 12 || password.length > 128) {
        await core.close();
        throw new Error('First start: set ADMIN_EMAIL and ADMIN_PASSWORD (12–128 characters) to create the admin account.');
      }
      await addAccount(email, 'Platform Admin', password, '', '', 'admin')
        .catch(error => { if (error?.code !== '23505') throw error; }); // another instance created it first
      console.log(`Admin account created for ${email}. You can now remove ADMIN_PASSWORD from the variables.`);
    } else {
      let demo = null;
      try {
        demo = JSON.parse(readFileSync('.local-credentials.json', 'utf8'));
        if (!await store.tenant(demo.tenant_id) || !await store.authenticateSeller(demo.seller_token)) demo = null;
      } catch { demo = null; }
      if (!demo) {
        const seeded = await seedDemoShop(store);
        demo = { tenant_id: seeded.tenant.id, seller_token: seeded.token, shop_name: seeded.tenant.name };
        console.log('Created a demo shop with sample products for the first portal login.');
      }
      const sellerPassword = newPassword(), adminPassword = newPassword();
      await addAccount('seller@demo.local', demo.shop_name, sellerPassword, demo.tenant_id, demo.seller_token, 'seller');
      await addAccount('admin@demo.local', 'Platform Admin', adminPassword, '', '', 'admin');
      mkdirSync('data', { recursive: true, mode: 0o700 });
      writeFileSync('data/portal-login.txt', `Seller: seller@demo.local / ${sellerPassword}\nAdmin: admin@demo.local / ${adminPassword}\n`, { mode: 0o600 });
      console.log('Initial login credentials: data/portal-login.txt');
    }
  }

  const ASSETS = Object.fromEntries(ASSET_FILES.map(([route, file, type]) =>
    [route, { body: readFileSync(new URL(file, import.meta.url)), type }]));
  const send = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

  /** Client address. Behind the platform's proxy, the last X-Forwarded-For entry is the one the proxy added. */
  function clientIp(req) {
    if (production) {
      const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map(v => v.trim()).filter(Boolean);
      if (forwarded.length) return forwarded[forwarded.length - 1];
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  async function account(req) {
    const sid = new RegExp(`(?:^|;\\s*)${COOKIE.replace('-', '\\-')}=([a-f0-9]{64})`).exec(req.headers.cookie || '')?.[1];
    if (!sid) return null;
    return db.one(`SELECT a.*, s.id AS sid FROM portal_sessions s JOIN portal_accounts a ON a.email=s.email
      WHERE s.id=? AND s.expires>?`, [hash(sid), Date.now()]);
  }

  async function proxy(path, method, body, credential) {
    const response = await fetch(base + path, {
      method,
      headers: { Authorization: `Bearer ${credential}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return [response.status, await response.json()];
  }

  // Bot-playground conversations are kept in the database (not memory) so any server instance can continue them.
  async function saveSimulator(sid, conversation) {
    await db.run(`INSERT INTO portal_simulator(sid,conversation_id,token_enc,created) VALUES(?,?,?,?)
      ON CONFLICT (sid) DO UPDATE SET conversation_id=excluded.conversation_id, token_enc=excluded.token_enc, created=excluded.created`,
    [sid, conversation.conversation_id, vault.seal(conversation.token, `simulator:${sid}`), Date.now()]);
  }
  async function loadSimulator(sid) {
    const row = await db.one('SELECT conversation_id,token_enc FROM portal_simulator WHERE sid=?', [sid]);
    return row ? { conversation_id: row.conversation_id, token: vault.open(row.token_enc, `simulator:${sid}`) } : null;
  }

  const maskPhone = phone => `${phone.slice(0, 3)}••••${phone.slice(-3)}`;
  async function sellerAccount(tenantId) {
    const row = await db.one("SELECT * FROM portal_accounts WHERE role='seller' AND tenant=?", [tenantId]);
    if (!row) fail(404, 'Seller not found');
    return row;
  }
  const sellerRow = async row => ({
    email: row.email, name: row.name, tenant_id: row.tenant,
    subscription: await store.subscription(row.tenant), stats: await store.sellerStats(row.tenant),
  });

  async function startSession(res, email) {
    const sid = randomHex();
    await db.run('DELETE FROM portal_sessions WHERE expires<=?', [Date.now()]);
    await db.run('INSERT INTO portal_sessions(id,email,expires) VALUES(?,?,?)', [hash(sid), email, Date.now() + SESSION_MS]);
    res.setHeader('Set-Cookie', `${COOKIE}=${sid}; ${cookieFlags}; Max-Age=${SESSION_MS / 1000}`);
  }

  async function handleAuth(req, res, path, body) {
    loginLimit(clientIp(req));
    const email = String(body.email || '').trim().toLowerCase(), password = String(body.password || '');
    if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 150) fail(400, 'Enter a valid email address');
    if (password.length < 12 || password.length > 128) fail(400, 'Password must be 12–128 characters');
    accountLimit(email);
    if (path === '/auth/register') {
      const name = String(body.name || '').trim();
      if (!name || name.length > 100) fail(400, 'Business name is required');
      if (await db.one('SELECT 1 AS x FROM portal_accounts WHERE email=?', [email])) fail(409, 'An account with this email already exists');
      await store.transaction(async () => {
        const created = await store.createTenant({ name });
        await addAccount(email, name, password, created.tenant.id, created.token, 'seller');
      }).catch(error => { if (error?.code === '23505') fail(409, 'An account with this email already exists'); throw error; });
    }
    const row = await db.one('SELECT * FROM portal_accounts WHERE email=?', [email]);
    const actual = scryptSync(password, row?.salt || 'invalid-account', 64);
    if (!row || !timingSafeEqual(actual, Buffer.from(row.password, 'hex'))) fail(401, 'Email or password is incorrect');
    if (row.role === 'seller' && await store.isSuspended(row.tenant)) {
      const reason = (await store.subscription(row.tenant)).suspended_reason;
      fail(403, `This account is suspended${reason ? `: ${reason}` : ''}. Contact the platform admin.`);
    }
    await startSession(res, email);
    return send(res, 200, { name: row.name, role: row.role, email });
  }

  async function handleAdmin(res, path, method, body, url) {
    if (path === '/admin/accounts' && method === 'GET') {
      return send(res, 200, { accounts: await db.all('SELECT email,name,role FROM portal_accounts ORDER BY role,email') });
    }
    if (path === '/admin/sellers' && method === 'GET') {
      const rows = await db.all("SELECT * FROM portal_accounts WHERE role='seller' ORDER BY name LIMIT 500");
      const sellers = [];
      for (const row of rows) if (await store.tenant(row.tenant)) sellers.push(await sellerRow(row));
      return send(res, 200, { sellers });
    }
    if (path === '/admin/payments' && method === 'GET') {
      const status = url.searchParams.get('status') || null;
      const names = Object.fromEntries((await db.all("SELECT tenant,name,email FROM portal_accounts WHERE role='seller'")).map(r => [r.tenant, r]));
      const payments = (await store.listPayments({ status })).map(p => ({ ...p, seller_name: names[p.tenant_id]?.name ?? 'Unknown', seller_email: names[p.tenant_id]?.email ?? '' }));
      return send(res, 200, { payments });
    }
    const decision = /^\/admin\/payments\/([a-f0-9-]{36})\/(approve|reject)$/.exec(path);
    if (decision && method === 'POST') {
      return send(res, 200, { payment: await store.decidePayment(decision[1], decision[2], body.reason) });
    }
    const action = /^\/admin\/sellers\/([a-f0-9-]{36})\/(plan|suspend|reactivate|rotate-token|reset-password)$/.exec(path);
    if (action && method === 'POST') {
      const [, tenantId, name] = action;
      const seller = await sellerAccount(tenantId);
      if (name === 'plan') await store.setPlan(tenantId, String(body.plan || ''), Number(body.days ?? 30));
      if (name === 'suspend') {
        await store.setSuspended(tenantId, true, body.reason);
        await db.run('DELETE FROM portal_sessions WHERE email=?', [seller.email]);
      }
      if (name === 'reactivate') await store.setSuspended(tenantId, false);
      if (name === 'rotate-token') {
        // The seller never sees this token; the portal stores the new one encrypted.
        await store.transaction(async () => {
          const fresh = await store.rotateSellerToken(tenantId);
          await db.run('UPDATE portal_accounts SET credential=? WHERE email=?', [vault.seal(fresh, seller.email), seller.email]);
        });
      }
      if (name === 'reset-password') {
        const password = newPassword(), salt = randomHex();
        await db.run('UPDATE portal_accounts SET salt=?, password=? WHERE email=?', [salt, passwordHash(password, salt), seller.email]);
        await db.run('DELETE FROM portal_sessions WHERE email=?', [seller.email]);
        await store.audit(tenantId, 'seller_password_reset', tenantId);
        return send(res, 200, { seller: await sellerRow(seller), password });
      }
      return send(res, 200, { seller: await sellerRow(await sellerAccount(tenantId)) });
    }
    fail(403, 'Admin route only');
  }

  async function handleSeller(res, a, path, method, body) {
    const subscription = await store.subscription(a.tenant);
    if (subscription.status === 'suspended') fail(403, 'This account is suspended. Contact the platform admin.');
    const credential = vault.open(a.credential, a.email);

    if (path === '/portal/health') return send(res, 200, await (await fetch(base + '/health')).json());
    if (path === '/portal/subscription' && method === 'GET') {
      const payments = (await store.listPayments({ tenantId: a.tenant })).map(p => ({ ...p, sender: maskPhone(p.sender) }));
      return send(res, 200, { subscription, plans: publicPlans(), payments, payment_numbers: paymentNumbers });
    }
    if (path === '/portal/subscription/request' && method === 'POST') {
      const payment = await store.requestPayment(a.tenant, body);
      return send(res, 201, { payment: { ...payment, sender: maskPhone(payment.sender) } });
    }
    if (path === '/portal/simulator' && method === 'POST') {
      const [status, result] = await proxy('/api/conversations', 'POST', { language: body.language }, credential);
      if (status < 300) await saveSimulator(a.sid, result);
      return send(res, status, { conversation_id: result.conversation_id, error: result.error });
    }
    if (path === '/portal/chat' && method === 'POST') {
      const conversation = await loadSimulator(a.sid);
      if (!conversation) fail(409, 'Start a simulator conversation');
      const [status, result] = await proxy('/api/chat', 'POST', { text: body.text, message_id: body.message_id }, conversation.token);
      return send(res, status, result);
    }
    const image = /^\/portal\/images\/([A-Z0-9_-]{1,40})$/.exec(path);
    if (image && method === 'GET') {
      // Binary pass-through of the seller's own product picture (used by the product list and the playground).
      const response = await fetch(`${base}/api/products/${image[1]}/image`, { headers: { Authorization: `Bearer ${credential}` } });
      if (!response.ok) fail(response.status, 'No image for this product');
      const bytes = Buffer.from(await response.arrayBuffer());
      res.writeHead(200, { 'Content-Type': response.headers.get('content-type'), 'Content-Length': bytes.length, 'Cache-Control': 'private, max-age=300' });
      return res.end(bytes);
    }
    if (IMAGE_UPLOAD.test(path) && method === 'POST') {
      const [status, result] = await proxy(path, method, body, credential);
      return send(res, status, result);
    }
    // Product removal/availability and the seller's bot replies and keyword rules.
    const sellerRoute = (method === 'DELETE' && /^\/api\/(?:products\/[A-Z0-9_-]{1,40}|bot\/rules\/[a-f0-9-]{36})$/.test(path)) ||
      (method === 'POST' && /^\/api\/products\/[A-Z0-9_-]{1,40}\/availability$/.test(path)) ||
      ((method === 'GET' || method === 'POST') && /^\/api\/bot\/(?:replies|rules)$/.test(path));
    if (sellerRoute) {
      const [status, result] = await proxy(path, method, body, credential);
      return send(res, status, result);
    }
    if (/^\/api\/(products(?:\/import)?|orders|conversations|messenger\/(inbox|outbox))(?:\/[a-f0-9-]{36}\/(?:confirm|reject|messages|resume|reply|revoke))?$/.test(path)) {
      const [status, result] = await proxy(path, method, body, credential);
      return send(res, status, result);
    }
    fail(404, 'Not found');
  }

  // ---- Signed-in account: change own password / sign-in email (current password required) ----
  function passwordMatches(row, password) {
    const actual = scryptSync(String(password ?? ''), row.salt, 64);
    return timingSafeEqual(actual, Buffer.from(row.password, 'hex'));
  }
  async function handleOwnAccount(res, a, path, body) {
    accountLimit(a.email); // bounds guessing of the current password
    if (!passwordMatches(a, body.current_password)) fail(401, 'Current password is incorrect');
    if (path === '/auth/password') {
      const next = String(body.new_password ?? '');
      if (next.length < 12 || next.length > 128) fail(400, 'New password must be 12–128 characters');
      if (next === String(body.current_password)) fail(400, 'Choose a new password that is different from the current one');
      const salt = randomHex();
      await store.transaction(async () => {
        await db.run('UPDATE portal_accounts SET salt=?, password=? WHERE email=?', [salt, passwordHash(next, salt), a.email]);
        // Sign out every other device; this browser stays signed in.
        await db.run('DELETE FROM portal_sessions WHERE email=? AND id<>?', [a.email, a.sid]);
        if (a.tenant) await store.audit(a.tenant, 'portal_password_changed', a.tenant);
      });
      return send(res, 200, { status: 'changed' });
    }
    const next = String(body.new_email ?? '').trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(next) || next.length > 150) fail(400, 'Enter a valid email address');
    if (next === a.email) fail(400, 'This is already your sign-in email');
    try {
      await store.transaction(async () => {
        if (await db.one('SELECT 1 AS x FROM portal_accounts WHERE email=?', [next])) fail(409, 'An account with this email already exists');
        // The seller's stored API credential is encrypted with the email as context: re-encrypt it for the new email.
        const credential = a.credential ? vault.seal(vault.open(a.credential, a.email), next) : '';
        await db.run('INSERT INTO portal_accounts(email,name,tenant,credential,salt,password,role) VALUES(?,?,?,?,?,?,?)',
          [next, a.name, a.tenant, credential, a.salt, a.password, a.role]);
        await db.run('UPDATE portal_sessions SET email=? WHERE email=?', [next, a.email]);
        await db.run('DELETE FROM portal_accounts WHERE email=?', [a.email]);
        if (a.tenant) await store.audit(a.tenant, 'portal_email_changed', a.tenant);
      });
    } catch (error) {
      if (error?.code === '23505') fail(409, 'An account with this email already exists');
      throw error;
    }
    return send(res, 200, { name: a.name, role: a.role, email: next });
  }

  /** Facebook Messenger webhook: passed through unchanged; the core API checks Meta's signature. */
  async function messengerWebhook(req, res, url) {
    const init = { method: req.method, headers: {} };
    if (req.method === 'POST') {
      init.body = await readBody(req, 262144);
      init.headers['Content-Type'] = 'application/json';
      if (req.headers['x-hub-signature-256']) init.headers['X-Hub-Signature-256'] = String(req.headers['x-hub-signature-256']);
    } else if (req.method !== 'GET') fail(405, 'Method not allowed');
    const response = await fetch(`${base}/webhooks/messenger${url.search}`, init);
    res.writeHead(response.status, { 'Content-Type': response.headers.get('content-type') || 'text/plain', 'Cache-Control': 'no-store' });
    res.end(Buffer.from(await response.arrayBuffer()));
    // Serverless functions may be frozen once the response is sent: keep processing the queued message.
    if (serverless && req.method === 'POST' && response.ok) {
      const { waitUntil } = await import('@vercel/functions');
      waitUntil(core.drain().catch(() => {}));
    }
  }

  async function handler(req, res) {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
      if (production) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname, method = req.method;

      // Platform health check (no host check: the platform may call it on an internal address).
      if (path === '/healthz' && method === 'GET') {
        try { await store.ping(); return send(res, 200, { status: 'ok' }); }
        catch { return send(res, 503, { status: 'database unavailable' }); }
      }
      if (!allowedHosts.includes(String(req.headers.host || '').toLowerCase())) fail(403, production ? 'Unknown host' : 'Local portal only');
      if (path === '/webhooks/messenger') return await messengerWebhook(req, res, url);
      const expectedOrigin = production ? publicOrigin : `http://${req.headers.host}`;
      if (method !== 'GET' && req.headers.origin !== expectedOrigin) fail(403, 'Invalid origin');

      if (ASSETS[path] && method === 'GET') {
        res.setHeader('Content-Type', ASSETS[path].type);
        return res.end(ASSETS[path].body);
      }
      if (path === '/public/plans' && method === 'GET') return send(res, 200, { plans: publicPlans() });

      let body = null;
      if (method === 'POST') {
        const limit = IMAGE_UPLOAD.test(path) ? MAX_IMAGE_REQUEST_BYTES : path === '/api/products/import' ? 262144 : 16384;
        try { body = JSON.parse((await readBody(req, limit)).toString()); }
        catch (error) { if (error.status) throw error; fail(400, 'Invalid JSON'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Invalid JSON');
      }

      if (path === '/auth/login' || path === '/auth/register') {
        if (method !== 'POST') fail(405, 'Method not allowed');
        return await handleAuth(req, res, path, body);
      }
      const a = await account(req);
      if (!a) fail(401, 'Sign in required');
      if (path === '/auth/me') return send(res, 200, { name: a.name, role: a.role, email: a.email });
      if ((path === '/auth/password' || path === '/auth/email') && method === 'POST') return await handleOwnAccount(res, a, path, body);
      if (path === '/auth/logout' && method === 'POST') {
        await db.run('DELETE FROM portal_sessions WHERE id=?', [a.sid]); // also removes its playground conversation
        res.setHeader('Set-Cookie', `${COOKIE}=; ${cookieFlags}; Max-Age=0`);
        return send(res, 200, {});
      }
      if (a.role === 'admin') return await handleAdmin(res, path, method, body, url);
      return await handleSeller(res, a, path, method, body);
    } catch (error) {
      if (!error.status) console.error(`Portal error on ${req.method} ${req.url?.split('?')[0]}: ${error.message}`);
      if (!res.headersSent) send(res, error.status || 500, { error: error.status ? error.message : 'Something went wrong. Please try again.' });
    }
  }

  return { handler, core, production, publicOrigin, port, close: () => core.close() };
}
