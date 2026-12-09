/**
 * GrowUp AI seller/admin portal (local MVP).
 * Serves the web app, keeps portal accounts + sessions, proxies seller actions to the
 * core bot API, and exposes subscription (manual bKash/Nagad TrxID) and admin controls.
 */
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/server.mjs';
import { createVault, hash, readBody, createLimiter } from '../src/security.mjs';
import { seedDemoShop } from '../src/demo.mjs';
import { publicPlans } from '../src/plans.mjs';
import { MAX_IMAGE_REQUEST_BYTES } from '../src/images.mjs';

const IMAGE_UPLOAD = /^\/api\/products\/[A-Z0-9_-]{1,40}\/image(?:\/delete)?$/;

process.umask(0o077);
const env = process.env;
const vault = createVault(env.DATA_KEY);
const port = Number(env.UI_PORT || 3100);

const core = createApp({
  dbPath: env.DB_PATH, dataKey: env.DATA_KEY, aiEnabled: env.AI_ENABLED === 'true',
  modelKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL,
  messenger: {
    tenantId: env.MESSENGER_TENANT_ID, appSecret: env.MESSENGER_APP_SECRET, verifyToken: env.MESSENGER_VERIFY_TOKEN,
    pageId: env.MESSENGER_PAGE_ID, pageToken: env.MESSENGER_PAGE_TOKEN, graphVersion: env.MESSENGER_GRAPH_VERSION,
    mode: env.MESSENGER_MODE,
  },
});
await new Promise(resolve => core.server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${core.server.address().port}`;
const store = core.store;

// Merchant numbers shown to sellers on the payment form (set them in .env).
const merchantNumber = value => (/^01[3-9]\d{8}$/.test(String(value || '')) ? value : null);
const paymentNumbers = { bkash: merchantNumber(env.PAYMENT_BKASH_NUMBER), nagad: merchantNumber(env.PAYMENT_NAGAD_NUMBER) };

const db = new DatabaseSync('data/portal.sqlite');
db.exec(`CREATE TABLE IF NOT EXISTS accounts(email TEXT PRIMARY KEY,name TEXT,tenant TEXT,credential TEXT,salt TEXT,password TEXT,role TEXT);
         CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,email TEXT,expires INTEGER);`);
const loginLimit = createLimiter(25);
const randomHex = () => randomBytes(32).toString('hex');
const newPassword = () => randomBytes(12).toString('base64url');
const passwordHash = (password, salt) => scryptSync(password, salt, 64).toString('hex');

function addAccount(email, name, password, tenant, credential, role) {
  const salt = randomHex();
  db.prepare('INSERT INTO accounts VALUES(?,?,?,?,?,?,?)')
    .run(email, name, tenant, vault.seal(credential, email), salt, passwordHash(password, salt), role);
}

// First start: create the demo seller (from setup, or a fresh demo shop) and an admin.
if (!db.prepare('SELECT 1 FROM accounts LIMIT 1').get()) {
  let demo = null;
  try {
    demo = JSON.parse(readFileSync('.local-credentials.json', 'utf8'));
    if (!store.tenant(demo.tenant_id) || !store.authenticateSeller(demo.seller_token)) demo = null;
  } catch { demo = null; }
  if (!demo) {
    const seeded = seedDemoShop(store);
    demo = { tenant_id: seeded.tenant.id, seller_token: seeded.token, shop_name: seeded.tenant.name };
    console.log('Created a demo shop with sample products for the first portal login.');
  }
  const sellerPassword = newPassword(), adminPassword = newPassword();
  addAccount('seller@demo.local', demo.shop_name, sellerPassword, demo.tenant_id, demo.seller_token, 'seller');
  addAccount('admin@demo.local', 'Platform Admin', adminPassword, '', '', 'admin');
  writeFileSync('data/portal-login.txt', `Seller: seller@demo.local / ${sellerPassword}\nAdmin: admin@demo.local / ${adminPassword}\n`, { mode: 0o600 });
  console.log('Initial login credentials: data/portal-login.txt');
}

const simulatorSessions = new Map();
const assets = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const send = (res, status, data) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

function account(req) {
  const sid = /\bgrowup=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
  return sid && db.prepare('SELECT a.*,s.id sid FROM sessions s JOIN accounts a ON a.email=s.email WHERE s.id=? AND s.expires>?')
    .get(hash(sid), Date.now());
}

async function proxy(path, method, body, credential) {
  const response = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${credential}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return [response.status, await response.json()];
}

const maskPhone = phone => `${phone.slice(0, 3)}••••${phone.slice(-3)}`;
const sellerAccount = tenantId => {
  const row = db.prepare("SELECT * FROM accounts WHERE role='seller' AND tenant=?").get(tenantId);
  if (!row) fail(404, 'Seller not found');
  return row;
};
const sellerRow = row => ({
  email: row.email, name: row.name, tenant_id: row.tenant,
  subscription: store.subscription(row.tenant), stats: store.sellerStats(row.tenant),
});

function startSession(res, email) {
  const sid = randomHex();
  db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(hash(sid), email, Date.now() + 28800000);
  res.setHeader('Set-Cookie', `growup=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`);
}

async function handleAuth(req, res, path, body) {
  loginLimit(req.socket.remoteAddress);
  const email = String(body.email || '').trim().toLowerCase(), password = String(body.password || '');
  if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 150) fail(400, 'Enter a valid email address');
  if (password.length < 12 || password.length > 128) fail(400, 'Password must be 12–128 characters');
  if (path === '/auth/register') {
    const name = String(body.name || '').trim();
    if (!name || name.length > 100) fail(400, 'Business name is required');
    if (db.prepare('SELECT 1 FROM accounts WHERE email=?').get(email)) fail(409, 'An account with this email already exists');
    const created = store.createTenant({ name });
    addAccount(email, name, password, created.tenant.id, created.token, 'seller');
  }
  const row = db.prepare('SELECT * FROM accounts WHERE email=?').get(email);
  const actual = scryptSync(password, row?.salt || 'invalid-account', 64);
  if (!row || !timingSafeEqual(actual, Buffer.from(row.password, 'hex'))) fail(401, 'Email or password is incorrect');
  if (row.role === 'seller' && store.isSuspended(row.tenant)) {
    const reason = store.subscription(row.tenant).suspended_reason;
    fail(403, `This account is suspended${reason ? `: ${reason}` : ''}. Contact the platform admin.`);
  }
  startSession(res, email);
  return send(res, 200, { name: row.name, role: row.role, email });
}

async function handleAdmin(res, path, method, body, url) {
  if (path === '/admin/accounts' && method === 'GET') {
    return send(res, 200, { accounts: db.prepare('SELECT email,name,role FROM accounts').all() });
  }
  if (path === '/admin/sellers' && method === 'GET') {
    const rows = db.prepare("SELECT * FROM accounts WHERE role='seller' ORDER BY name").all();
    return send(res, 200, { sellers: rows.filter(row => store.tenant(row.tenant)).map(sellerRow) });
  }
  if (path === '/admin/payments' && method === 'GET') {
    const status = url.searchParams.get('status') || null;
    const names = Object.fromEntries(db.prepare("SELECT tenant,name,email FROM accounts WHERE role='seller'").all().map(r => [r.tenant, r]));
    const payments = store.listPayments({ status }).map(p => ({ ...p, seller_name: names[p.tenant_id]?.name ?? 'Unknown', seller_email: names[p.tenant_id]?.email ?? '' }));
    return send(res, 200, { payments });
  }
  const decision = /^\/admin\/payments\/([a-f0-9-]{36})\/(approve|reject)$/.exec(path);
  if (decision && method === 'POST') {
    return send(res, 200, { payment: store.decidePayment(decision[1], decision[2], body.reason) });
  }
  const action = /^\/admin\/sellers\/([a-f0-9-]{36})\/(plan|suspend|reactivate|rotate-token|reset-password)$/.exec(path);
  if (action && method === 'POST') {
    const [, tenantId, name] = action;
    const seller = sellerAccount(tenantId);
    if (name === 'plan') store.setPlan(tenantId, String(body.plan || ''), Number(body.days ?? 30));
    if (name === 'suspend') {
      store.setSuspended(tenantId, true, body.reason);
      db.prepare('DELETE FROM sessions WHERE email=?').run(seller.email);
    }
    if (name === 'reactivate') store.setSuspended(tenantId, false);
    if (name === 'rotate-token') {
      // The seller never sees this token; the portal stores the new one encrypted.
      const fresh = store.rotateSellerToken(tenantId);
      db.prepare('UPDATE accounts SET credential=? WHERE email=?').run(vault.seal(fresh, seller.email), seller.email);
    }
    if (name === 'reset-password') {
      const password = newPassword(), salt = randomHex();
      db.prepare('UPDATE accounts SET salt=?, password=? WHERE email=?').run(salt, passwordHash(password, salt), seller.email);
      db.prepare('DELETE FROM sessions WHERE email=?').run(seller.email);
      store.audit(tenantId, 'seller_password_reset', tenantId);
      return send(res, 200, { seller: sellerRow(seller), password });
    }
    return send(res, 200, { seller: sellerRow(sellerAccount(tenantId)) });
  }
  fail(403, 'Admin route only');
}

async function handleSeller(res, a, path, method, body) {
  const subscription = store.subscription(a.tenant);
  if (subscription.status === 'suspended') fail(403, 'This account is suspended. Contact the platform admin.');
  const credential = vault.open(a.credential, a.email);

  if (path === '/portal/health') return send(res, 200, await (await fetch(base + '/health')).json());
  if (path === '/portal/subscription' && method === 'GET') {
    const payments = store.listPayments({ tenantId: a.tenant }).map(p => ({ ...p, sender: maskPhone(p.sender) }));
    return send(res, 200, { subscription, plans: publicPlans(), payments, payment_numbers: paymentNumbers });
  }
  if (path === '/portal/subscription/request' && method === 'POST') {
    const payment = store.requestPayment(a.tenant, body);
    return send(res, 201, { payment: { ...payment, sender: maskPhone(payment.sender) } });
  }
  if (path === '/portal/simulator' && method === 'POST') {
    const [status, result] = await proxy('/api/conversations', 'POST', { language: body.language }, credential);
    if (status < 300) simulatorSessions.set(a.sid, result);
    return send(res, status, { conversation_id: result.conversation_id, error: result.error });
  }
  if (path === '/portal/chat' && method === 'POST') {
    const conversation = simulatorSessions.get(a.sid);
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
  if (/^\/api\/(products(?:\/import)?|orders|conversations|messenger\/(inbox|outbox))(?:\/[a-f0-9-]{36}\/(?:confirm|reject|messages|resume|reply|revoke))?$/.test(path)) {
    const [status, result] = await proxy(path, method, body, credential);
    return send(res, status, result);
  }
  fail(404, 'Not found');
}

const server = createServer(async (req, res) => {
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'");
    const host = req.headers.host;
    if (![`localhost:${port}`, `127.0.0.1:${port}`].includes(host)) fail(403, 'Local portal only');
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname, method = req.method;
    if (method !== 'GET' && req.headers.origin !== `http://${host}`) fail(403, 'Invalid origin');

    if (assets[path] && method === 'GET') {
      res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html');
      return res.end(readFileSync(new URL(assets[path], import.meta.url)));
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
    const a = account(req);
    if (!a) fail(401, 'Sign in required');
    if (path === '/auth/me') return send(res, 200, { name: a.name, role: a.role, email: a.email });
    if (path === '/auth/logout' && method === 'POST') {
      db.prepare('DELETE FROM sessions WHERE id=?').run(a.sid);
      simulatorSessions.delete(a.sid);
      res.setHeader('Set-Cookie', 'growup=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return send(res, 200, {});
    }
    if (a.role === 'admin') return await handleAdmin(res, path, method, body, url);
    return await handleSeller(res, a, path, method, body);
  } catch (error) {
    if (!res.headersSent) send(res, error.status || 400, { error: error.status ? error.message : 'Invalid request' });
  }
});
server.listen(port, '127.0.0.1', () => console.log(`GrowUp AI portal: http://127.0.0.1:${port}`));
