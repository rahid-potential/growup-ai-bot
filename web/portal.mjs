/**
 * GrowUp AI seller/admin portal: the request handler shared by
 *   - web/server.mjs   (local `npm run portal`, or any always-on host), and
 *   - api/index.mjs    (Vercel serverless function).
 * Serves the web app, keeps portal accounts + sessions, proxies seller actions to the
 * core bot API, and exposes subscription (manual bKash/Nagad TrxID) and admin controls.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { createApp } from '../src/server.mjs';
import { databaseConfig, isProduction, messengerConfig } from '../src/config.mjs';
import { createVault, hash, readBody, createLimiter, cleanText, objectKeys } from '../src/security.mjs';
import { facebookLoginUrl, pagesFromLoginCode, setPageSubscription } from '../src/messenger.mjs';
import { callModel, PROVIDERS } from '../src/ai-providers.mjs';
import { isLegalPage, legalPage, supportEmail } from './legal.mjs';
import { TOOLS } from '../src/agent.mjs';
import { seedDemoShop } from '../src/demo.mjs';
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
/**
 * Sends the password-reset email. Gmail SMTP when SMTP_USER and SMTP_PASS (a Google app password) are set;
 * on a local computer without them the code is printed in the terminal; online without them reset is off.
 */
function defaultMailer(env, production) {
  const user = String(env.SMTP_USER || '').trim(), pass = String(env.SMTP_PASS || '').replace(/\s+/g, '');
  if (user && pass) {
    let transport = null;
    return async message => {
      if (!transport) {
        const nodemailer = (await import('nodemailer')).default;
        transport = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
      }
      await transport.sendMail({ from: env.MAIL_FROM || `GrowUp AI <${user}>`, ...message });
    };
  }
  // Local computer only: the subject carries the code, so it is printed for testing.
  if (!production) return async message => { console.log(`[local email to ${message.to}] ${message.subject}`); };
  return null;
}

export async function createPortal(env = process.env, { database, mailer, graphFetch, aiFetch, aiClient, captchaFetch } = {}) {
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
    ...(aiClient ? { aiClient } : {}), // tests and local checks only
  });
  await new Promise(resolve => core.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${core.server.address().port}`;
  const store = core.store, db = store.db;

  // ---- Facebook: sellers connect their own Page with Facebook Login ----
  const fb = messengerConfig(env);
  const fbFetch = graphFetch || globalThis.fetch;
  const facebookReady = Boolean(/^\d{1,64}$/.test(fb.appId || '') && fb.appSecret && fb.verifyToken &&
    /^v\d{1,3}\.\d{1,2}$/.test(fb.graphVersion || ''));
  const FB_COOKIE = production ? '__Host-growup-fb' : 'growup-fb';
  const FB_CONNECT_MS = 10 * 60 * 1000;
  const fbCallback = req => `${production ? publicOrigin : `http://${req.headers.host}`}/portal/messenger/callback`;
  const fbGraph = { appId: fb.appId, appSecret: fb.appSecret, graphVersion: fb.graphVersion, fetchImpl: fbFetch };
  const unsubscribe = page => page && setPageSubscription({ ...fbGraph, pageId: page.page_id, pageToken: page.token, subscribe: false })
    .catch(() => console.error('Could not unsubscribe a Facebook Page (it may already be removed).'));

  // Merchant numbers shown to sellers on the payment form.
  const merchantNumber = value => (/^01[3-9]\d{8}$/.test(String(value || '')) ? value : null);
  const paymentNumbers = { bkash: merchantNumber(env.PAYMENT_BKASH_NUMBER), nagad: merchantNumber(env.PAYMENT_NAGAD_NUMBER) };
  // Once: turn the older PAYMENT_BKASH_NUMBER / PAYMENT_NAGAD_NUMBER settings into payment methods the admin can edit.
  if (!await db.one("SELECT 1 AS x FROM metadata WHERE key='payment_methods_seeded'")) {
    await store.transaction(async () => {
      await db.lock('payment-methods-seed');
      if (await db.one("SELECT 1 AS x FROM metadata WHERE key='payment_methods_seeded'")) return;
      for (const [name, number] of [['bKash', paymentNumbers.bkash], ['Nagad', paymentNumbers.nagad]]) {
        if (number) await store.savePaymentMethod({ kind: 'mobile', name, account_number: number, note: 'Use Send Money and keep the TrxID from the confirmation SMS.' });
      }
      await db.run("INSERT INTO metadata(key,value) VALUES('payment_methods_seeded','1') ON CONFLICT (key) DO NOTHING");
    });
  }
  const sendMail = mailer === undefined ? defaultMailer(env, production) : mailer;
  const RESET_CODE_MS = 10 * 60 * 1000, RESET_TOKEN_MS = 15 * 60 * 1000, RESET_RESEND_MS = 60 * 1000, RESET_TRIES = 5;
  const resetEmailLimit = createLimiter(5, 60 * 60 * 1000); // codes per email per hour (per server instance)

  const loginLimit = createLimiter(25);                       // per client IP per minute
  const inquiryLimit = createLimiter(10, 60 * 60 * 1000);     // contact-form requests per client IP per hour
  /** The public support address: the admin's setting, else SUPPORT_EMAIL. */
  const contactEmail = async () => supportEmail({ SUPPORT_EMAIL: await store.platformSetting('support_email') }) || supportEmail(env);
  const accountLimit = createLimiter(10, 15 * 60 * 1000);     // per email per 15 minutes
  const registerLimit = createLimiter(10, 60 * 60 * 1000);    // new accounts per client IP per hour

  // ---- Captcha (Cloudflare Turnstile): on only when both keys are set ----
  const captcha = {
    siteKey: /^[0-9A-Za-z_-]{10,100}$/.test(env.TURNSTILE_SITE_KEY || '') ? env.TURNSTILE_SITE_KEY : '',
    secret: String(env.TURNSTILE_SECRET_KEY || ''),
  };
  const captchaReady = Boolean(captcha.siteKey && captcha.secret);
  if (production && (env.TURNSTILE_SITE_KEY || env.TURNSTILE_SECRET_KEY) && !captchaReady) {
    console.warn('Captcha is off: set both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY.');
  }
  const CAPTCHA_HOST = 'https://challenges.cloudflare.com';
  const CAPTCHA_MISSING = 'Please complete the "I am human" check and try again.';
  /** Refuses the request unless Cloudflare confirms the visitor's one-time captcha token. */
  async function checkCaptcha(req, body) {
    if (!captchaReady) return;
    const token = typeof body.captcha === 'string' ? body.captcha : '';
    if (!token || token.length > 2048) fail(400, CAPTCHA_MISSING);
    let result;
    try {
      const response = await (captchaFetch || globalThis.fetch)(`${CAPTCHA_HOST}/turnstile/v0/siteverify`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret: captcha.secret, response: token, remoteip: clientIp(req) }).toString(),
      });
      result = await response.json();
    } catch {
      console.error('Could not reach Cloudflare to check a captcha.');
      fail(503, 'The "I am human" check is not working right now. Please try again in a minute.');
    }
    if (result?.success !== true) fail(400, 'The "I am human" check failed or expired. Please try it again.');
  }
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
      registerLimit(clientIp(req));
      await checkCaptcha(req, body);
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
    // ---- AI providers (keys are write-only: never returned, stored encrypted) ----
    if (path === '/admin/ai' && method === 'GET') return send(res, 200, { providers: await store.listAiProviders() });
    if (path === '/admin/ai' && method === 'POST') return send(res, 200, { provider: await store.saveAiProvider(body) });
    if (path === '/admin/ai/test' && method === 'POST') {
      const provider = String(body.provider || '');
      if (!PROVIDERS[provider]) fail(400, 'Unknown AI provider');
      const chosen = await store.aiProviderForCheck(provider);
      const target = { ...chosen, ...(aiFetch ? { fetchImpl: aiFetch } : {}) };
      const system = 'This is a connection check for a shop assistant. Use search_products to look for the product, then answer in one short sentence.';
      const transcript = [{ role: 'user', text: 'Do you have a black t-shirt?' }];
      let step = 'first request';
      try {
        const first = await callModel(target, { system, transcript, tools: TOOLS });
        if (first.toolCalls.length) {
          // Second request: send a tool result back, as a real chat does.
          step = 'tool result request';
          transcript.push({ role: 'assistant', text: first.text, toolCalls: first.toolCalls },
            { role: 'tool', results: first.toolCalls.map(c => ({ id: c.id, name: c.name, content: JSON.stringify({ matches: [{ sku: 'TEST-1', name: 'Cotton T-shirt', variant: 'Black / M', price_taka: 650, available: true }] }) })) });
          await callModel(target, { system, transcript, tools: TOOLS });
        }
        return send(res, 200, { ok: true, message: `Working. The model ${first.toolCalls.length ? 'used a tool and answered' : 'answered'}.` });
      } catch (error) {
        const reason = error?.name === 'ProviderError' ? error.message : 'request failed';
        console.warn(`[ai] check key ${provider} (${target.model || 'default model'}) failed at the ${step}: ${reason}`);
        return send(res, 200, { ok: false, message: `Not working (${step}): ${reason}.` });
      }
    }
    const aiKey = /^\/admin\/ai\/(anthropic|openai|gemini|groq)$/.exec(path);
    if (aiKey && method === 'DELETE') return send(res, 200, await store.deleteAiKey(aiKey[1]));
    if (path === '/admin/messenger' && method === 'GET') {
      return send(res, 200, { ...facebookStatus(), pages: await store.listMessengerPages() });
    }
    const adminPage = /^\/admin\/messenger\/([a-f0-9-]{36})$/.exec(path);
    if (adminPage && method === 'DELETE') {
      const removed = await store.disconnectMessengerPage(adminPage[1], 'admin');
      if (!removed) fail(404, 'This seller has no connected Page');
      await unsubscribe(removed);
      return send(res, 200, { status: 'disconnected' });
    }
    if (path === '/admin/settings' && method === 'GET') {
      return send(res, 200, { support_email: await store.platformSetting('support_email'), env_support_email: supportEmail(env) || '', email_ready: Boolean(sendMail) });
    }
    if (path === '/admin/settings' && method === 'POST') {
      objectKeys(body, ['support_email']);
      return send(res, 200, await store.setSupportEmail(body.support_email));
    }
    if (path === '/admin/inquiries' && method === 'GET') {
      const status = url.searchParams.get('status') || null;
      return send(res, 200, { inquiries: await store.listInquiries({ status }), counts: await store.inquiryCounts(), email_ready: Boolean(sendMail) });
    }
    const inquiryRoute = /^\/admin\/inquiries\/([a-f0-9-]{36})(?:\/(reply|status))?$/.exec(path);
    if (inquiryRoute) {
      const [, id, action] = inquiryRoute;
      if (!action && method === 'GET') return send(res, 200, { inquiry: await store.inquiry(id) });
      if (!action && method === 'DELETE') return send(res, 200, await store.deleteInquiry(id));
      if (action === 'status' && method === 'POST') return send(res, 200, { inquiry: await store.setInquiryStatus(id, String(body.status || '')) });
      if (action === 'reply' && method === 'POST') {
        objectKeys(body, ['message']);
        const reply = cleanText(String(body.message ?? ''), 'reply', 2, 4000);
        if (!sendMail) fail(503, 'Email is not set up yet (SMTP_USER and SMTP_PASS).');
        const inquiry = await store.inquiry(id);
        const support = await contactEmail();
        const quoted = inquiry.message.split('\n').map(line => `> ${line}`).join('\n');
        try {
          await sendMail({
            to: inquiry.email,
            ...(support ? { replyTo: support } : {}),
            subject: 'Re: Your message to GrowUp AI',
            text: `Hello ${inquiry.name},\n\n${reply}\n\nGrowUp AI${support ? `\n${support}` : ''}\n\n` +
              `Your message (${new Date(inquiry.created_at).toUTCString()}):\n${quoted}\n`,
          });
        } catch (error) {
          console.error(`Inquiry reply email failed: ${error?.message}`);
          fail(503, 'The email could not be sent right now. Please try again in a few minutes.');
        }
        return send(res, 200, { inquiry: await store.addInquiryReply(id, reply) });
      }
    }
    if (path === '/admin/plans' && method === 'GET') return send(res, 200, { plans: await store.listPlansAdmin() });
    if (path === '/admin/plans' && method === 'POST') return send(res, 201, { plan: await store.createPlan(body) });
    const planRoute = /^\/admin\/plans\/([a-z][a-z0-9-]{1,23})(?:\/(settings)|\/changes\/([a-f0-9-]{36}))?$/.exec(path);
    if (planRoute) {
      const [, planId, settings, versionId] = planRoute;
      if (versionId && method === 'DELETE') return send(res, 200, await store.cancelPlanChange(planId, versionId));
      if (settings && method === 'POST') return send(res, 200, { plan: await store.updatePlanSettings(planId, body) });
      if (!settings && !versionId && method === 'POST') return send(res, 200, { plan: await store.changePlan(planId, body) });
    }
    if (path === '/admin/payment-methods') {
      if (method === 'GET') return send(res, 200, { methods: await store.listPaymentMethods() });
      if (method === 'POST') return send(res, 200, { method: await store.savePaymentMethod(body) });
    }
    const paymentMethod = /^\/admin\/payment-methods\/([a-f0-9-]{36})$/.exec(path);
    if (paymentMethod && method === 'DELETE') return send(res, 200, await store.deletePaymentMethod(paymentMethod[1]));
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

  async function handleSeller(req, res, a, path, method, body) {
    const subscription = await store.subscription(a.tenant);
    if (subscription.status === 'suspended') fail(403, 'This account is suspended. Contact the platform admin.');
    const credential = vault.open(a.credential, a.email);

    if (path === '/portal/health') return send(res, 200, await (await fetch(base + '/health')).json());
    if (path.startsWith('/portal/messenger')) return await handleSellerMessenger(req, res, a, path, method, body);
    if (path === '/portal/ai' && method === 'GET') {
      const providers = (await store.listAiProviders()).filter(p => p.enabled && p.has_key).map(p => p.label);
      const health = await (await fetch(base + '/health')).json();
      return send(res, 200, { ...(await store.botSettings(a.tenant)), providers, ai_ready: health.ai_enabled });
    }
    if (path === '/portal/ai' && method === 'POST') return send(res, 200, await store.saveBotSettings(a.tenant, body));
    // Offers: the seller's discounts. The bot and the AI apply them through src/offers.mjs.
    if (path === '/portal/offers' && method === 'GET') {
      const products = (await store.listProducts(a.tenant)).map(p => ({ sku: p.sku, name: p.name, variant: p.variant, price_minor: p.price_minor }));
      return send(res, 200, { offers: await store.listOffers(a.tenant), products, now: Date.now() });
    }
    if (path === '/portal/offers' && method === 'POST') return send(res, 201, { offer: await store.saveOffer(a.tenant, body) });
    const offerId = /^\/portal\/offers\/([0-9a-f-]{36})$/.exec(path)?.[1];
    if (offerId && method === 'POST') return send(res, 200, { offer: await store.saveOffer(a.tenant, body, offerId) });
    if (offerId && method === 'DELETE') { await store.deleteOffer(a.tenant, offerId); return send(res, 200, { status: 'deleted' }); }
    if (path === '/portal/subscription' && method === 'GET') {
      const payments = (await store.listPayments({ tenantId: a.tenant })).map(p => ({ ...p, sender: maskPhone(p.sender) }));
      const methods = (await store.listPaymentMethods({ activeOnly: true })).map(({ active, created_at, ...m }) => m);
      return send(res, 200, { subscription, plans: await store.publicPlans(), payments, payment_methods: methods });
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
    if (/^\/api\/(products(?:\/import)?|orders|conversations|messenger\/(inbox|outbox))(?:\/[a-f0-9-]{36}\/(?:confirm|reject|messages|resume|reply|revoke|takeover))?$/.test(path)) {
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

  // ---- Facebook Page connection ----
  function facebookStatus() {
    return {
      facebook_ready: facebookReady, mode: fb.mode === 'live' ? 'live' : 'dry-run',
      webhook_url: `${publicOrigin || `http://localhost:${port}`}/webhooks/messenger`,
      redirect_url: `${publicOrigin || `http://localhost:${port}`}/portal/messenger/callback`,
    };
  }
  const goChannels = (res, result) => { res.writeHead(303, { Location: `/?view=channels&facebook=${result}`, 'Cache-Control': 'no-store' }); res.end(); };
  const clearFbCookie = res => res.setHeader('Set-Cookie', `${FB_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${production ? '; Secure' : ''}`);

  async function handleSellerMessenger(req, res, a, path, method, body) {
    if (path === '/portal/messenger' && method === 'GET') {
      const page = await store.messengerPage(a.tenant);
      const pending = await db.one('SELECT pages_enc FROM messenger_connects WHERE tenant_id=? AND pages_enc IS NOT NULL AND expires>?', [a.tenant, Date.now()]);
      const choices = pending ? vault.open(pending.pages_enc, `messenger-connect:${a.tenant}`).map(p => ({ id: p.id, name: p.name })) : null;
      const { facebook_ready, mode } = facebookStatus();
      return send(res, 200, { facebook_ready, mode, page, choices });
    }
    if (path === '/portal/messenger/start' && method === 'POST') {
      if (!facebookReady) fail(503, 'Facebook connection is not set up on this platform yet. Contact the platform admin.');
      const state = randomHex(), nonce = randomHex();
      await db.run(`INSERT INTO messenger_connects(tenant_id,state_hash,nonce_hash,expires,pages_enc) VALUES(?,?,?,?,NULL)
        ON CONFLICT (tenant_id) DO UPDATE SET state_hash=excluded.state_hash, nonce_hash=excluded.nonce_hash, expires=excluded.expires, pages_enc=NULL`,
      [a.tenant, hash(state), hash(nonce), Date.now() + FB_CONNECT_MS]);
      // SameSite=Lax: sent when Facebook redirects back (a top-level GET), never on cross-site POSTs.
      res.setHeader('Set-Cookie', `${FB_COOKIE}=${nonce}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${FB_CONNECT_MS / 1000}${production ? '; Secure' : ''}`);
      return send(res, 200, { url: facebookLoginUrl({ appId: fb.appId, graphVersion: fb.graphVersion, redirectUri: fbCallback(req), state, configId: fb.loginConfigId }) });
    }
    if (path === '/portal/messenger/connect' && method === 'POST') {
      const pending = await db.one('SELECT pages_enc FROM messenger_connects WHERE tenant_id=? AND pages_enc IS NOT NULL AND expires>?', [a.tenant, Date.now()]);
      if (!pending) fail(400, 'This Facebook login has expired. Click Connect Facebook Page again.');
      const chosen = vault.open(pending.pages_enc, `messenger-connect:${a.tenant}`).find(p => p.id === String(body.page_id || ''));
      if (!chosen) fail(400, 'Choose one of your Pages');
      const owner = await store.messengerPageById(chosen.id);
      if (owner && owner.tenant_id !== a.tenant) fail(409, 'This Facebook Page is already connected to another GrowUp AI shop.');
      try { await setPageSubscription({ ...fbGraph, pageId: chosen.id, pageToken: chosen.token, subscribe: true }); }
      catch { fail(502, 'Facebook did not accept the connection. Make sure you manage this Page, then try again.'); }
      const previous = await store.connectMessengerPage(a.tenant, { page_id: chosen.id, page_name: chosen.name, token: chosen.token });
      await db.run('DELETE FROM messenger_connects WHERE tenant_id=?', [a.tenant]);
      await unsubscribe(previous);
      return send(res, 200, { page: await store.messengerPage(a.tenant) });
    }
    // Test message through the Messenger pipeline; works without a Page or the Facebook app settings.
    if (path === '/portal/messenger/test' && method === 'POST') {
      const [status, data] = await proxy('/api/messenger/simulate', 'POST', body, vault.open(a.credential, a.email));
      return send(res, status, data);
    }
    if (path === '/portal/messenger/cancel' && method === 'POST') {
      await db.run('DELETE FROM messenger_connects WHERE tenant_id=?', [a.tenant]);
      return send(res, 200, {});
    }
    if (path === '/portal/messenger' && method === 'DELETE') {
      const removed = await store.disconnectMessengerPage(a.tenant);
      await unsubscribe(removed);
      return send(res, 200, { status: removed ? 'disconnected' : 'not_connected' });
    }
    fail(404, 'Not found');
  }

  async function facebookCallback(req, res, url) {
    clearFbCookie(res);
    const state = url.searchParams.get('state') || '';
    const nonce = new RegExp(`(?:^|;\\s*)${FB_COOKIE}=([a-f0-9]{64})`).exec(req.headers.cookie || '')?.[1];
    const row = /^[a-f0-9]{64}$/.test(state) ? await db.one('SELECT * FROM messenger_connects WHERE state_hash=?', [hash(state)]) : null;
    if (!row || row.pages_enc || Number(row.expires) < Date.now() || !nonce || !sameHex(hash(nonce), row.nonce_hash)) return goChannels(res, 'expired');
    // The state works once.
    await db.run('UPDATE messenger_connects SET state_hash=? WHERE tenant_id=?', [`used:${randomHex()}`, row.tenant_id]);
    if (url.searchParams.get('error') || !url.searchParams.get('code')) {
      await db.run('DELETE FROM messenger_connects WHERE tenant_id=?', [row.tenant_id]);
      return goChannels(res, 'cancelled');
    }
    let pages;
    try { pages = await pagesFromLoginCode({ ...fbGraph, redirectUri: fbCallback(req), code: url.searchParams.get('code') }); }
    catch {
      await db.run('DELETE FROM messenger_connects WHERE tenant_id=?', [row.tenant_id]);
      return goChannels(res, 'failed');
    }
    if (!pages.length) {
      await db.run('DELETE FROM messenger_connects WHERE tenant_id=?', [row.tenant_id]);
      return goChannels(res, 'nopages');
    }
    await db.run('UPDATE messenger_connects SET pages_enc=?, expires=? WHERE tenant_id=?',
      [vault.seal(pages, `messenger-connect:${row.tenant_id}`), Date.now() + FB_CONNECT_MS, row.tenant_id]);
    return goChannels(res, 'choose');
  }

  // ---- Forgot password: 6-digit code by email -> confirm the code -> set a new password ----
  const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const codeHash = (email, code) => vault.fingerprint(String(code), `password-reset:${email}`);
  const RESET_SENT = 'If an account exists for this email, we sent a 6-digit code to it. The code works for 10 minutes.';

  async function handleForgot(req, res, path, body) {
    loginLimit(clientIp(req));
    const email = String(body.email || '').trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 150) fail(400, 'Enter your full email address');
    const now = Date.now();

    if (path === '/auth/forgot') {
      if (!sendMail) fail(503, 'Password reset by email is not set up yet. Contact the platform admin.');
      await checkCaptcha(req, body);
      const row = await db.one('SELECT email FROM portal_accounts WHERE email=?', [email]);
      // Same answer whether or not the email has an account, so the form cannot be used to find accounts.
      if (!row) return send(res, 200, { status: 'sent', message: RESET_SENT });
      const previous = await db.one('SELECT sent_at FROM password_resets WHERE email=?', [email]);
      if (previous && now - Number(previous.sent_at) < RESET_RESEND_MS) return send(res, 200, { status: 'sent', message: RESET_SENT });
      resetEmailLimit(email);
      const code = String(randomInt(0, 1000000)).padStart(6, '0');
      await db.run(`INSERT INTO password_resets(email,code_hash,code_expires,attempts,token_hash,token_expires,sent_at) VALUES(?,?,?,0,NULL,NULL,?)
        ON CONFLICT (email) DO UPDATE SET code_hash=excluded.code_hash, code_expires=excluded.code_expires, attempts=0,
        token_hash=NULL, token_expires=NULL, sent_at=excluded.sent_at`, [email, codeHash(email, code), now + RESET_CODE_MS, now]);
      try {
        await sendMail({
          to: email,
          subject: `${code} is your GrowUp AI password reset code`,
          text: `Your GrowUp AI password reset code is ${code}.\nIt works for 10 minutes. If you did not ask to reset your password, ignore this email; your password stays the same.\n\n` +
            `আপনার GrowUp AI পাসওয়ার্ড রিসেট কোড: ${code}\nকোডটি ১০ মিনিট কাজ করবে। আপনি অনুরোধ না করলে এই ইমেইলটি উপেক্ষা করুন।`,
        });
      } catch (error) {
        await db.run('DELETE FROM password_resets WHERE email=?', [email]);
        console.error(`Password reset email failed: ${error?.message}`);
        fail(503, 'We could not send the email right now. Please try again in a few minutes.');
      }
      return send(res, 200, { status: 'sent', message: RESET_SENT });
    }

    const row = await db.one('SELECT * FROM password_resets WHERE email=?', [email]);
    if (path === '/auth/forgot/verify') {
      const code = String(body.code || '').replace(/\s+/g, '');
      if (!/^\d{6}$/.test(code)) fail(400, 'Enter the 6-digit code from the email');
      const wrong = 'The code is wrong or has expired. Check the email or ask for a new code.';
      if (!row || !row.code_hash || Number(row.code_expires) < now) fail(400, wrong);
      if (!sameHex(codeHash(email, code), row.code_hash)) {
        // Every wrong try counts; after five the code stops working.
        if (row.attempts + 1 >= RESET_TRIES) {
          await db.run("UPDATE password_resets SET code_hash='', attempts=? WHERE email=?", [row.attempts + 1, email]);
          fail(400, 'Too many wrong codes. Ask for a new code.');
        }
        await db.run('UPDATE password_resets SET attempts=attempts+1 WHERE email=?', [email]);
        fail(400, wrong);
      }
      const token = randomHex();
      await db.run("UPDATE password_resets SET code_hash='', token_hash=?, token_expires=? WHERE email=?", [hash(token), now + RESET_TOKEN_MS, email]);
      return send(res, 200, { status: 'verified', reset_token: token });
    }

    if (path === '/auth/forgot/reset') {
      if (!row || !row.token_hash || Number(row.token_expires) < now || !sameHex(hash(String(body.reset_token || '')), row.token_hash)) {
        fail(400, 'This reset has expired. Start again with Forgot password.');
      }
      const next = String(body.new_password ?? '');
      if (next.length < 12 || next.length > 128) fail(400, 'New password must be 12–128 characters');
      const account = await db.one('SELECT email,tenant FROM portal_accounts WHERE email=?', [email]);
      if (!account) fail(400, 'This reset has expired. Start again with Forgot password.');
      const salt = randomHex();
      await store.transaction(async () => {
        await db.run('UPDATE portal_accounts SET salt=?, password=? WHERE email=?', [salt, passwordHash(next, salt), email]);
        await db.run('DELETE FROM portal_sessions WHERE email=?', [email]); // sign out every device
        await db.run('DELETE FROM password_resets WHERE email=?', [email]);
        if (account.tenant) await store.audit(account.tenant, 'portal_password_reset_by_email', account.tenant);
      });
      return send(res, 200, { status: 'changed' });
    }
    fail(404, 'Not found');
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
      // The captcha needs Cloudflare's script and its frame; nothing else from outside is allowed.
      const outside = captchaReady ? ` ${CAPTCHA_HOST}` : '';
      res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'self'${outside}; frame-src 'self'${outside}; style-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'`);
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

      if (method === 'GET' && isLegalPage(path)) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.end(legalPage(path, { email: await contactEmail() }));
      }
      if (path === '/public/captcha' && method === 'GET') return send(res, 200, { site_key: captchaReady ? captcha.siteKey : '' });
      if (path === '/public/contact' && method === 'GET') return send(res, 200, { support_email: await contactEmail() });
      if (ASSETS[path] && method === 'GET') {
        res.setHeader('Content-Type', ASSETS[path].type);
        return res.end(ASSETS[path].body);
      }
      if (path === '/public/plans' && method === 'GET') return send(res, 200, { plans: await store.publicPlans() });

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
      // Facebook sends the seller back here. The session cookie (SameSite=Strict) is not sent on this
      // cross-site redirect, so the login is matched by its one-time state plus a short-lived browser nonce.
      if (path === '/portal/messenger/callback' && method === 'GET') return await facebookCallback(req, res, url);
      if (path.startsWith('/auth/forgot')) {
        if (method !== 'POST') fail(405, 'Method not allowed');
        return await handleForgot(req, res, path, body);
      }
      if (path === '/public/inquiry') {
        if (method !== 'POST') fail(405, 'Method not allowed');
        inquiryLimit(clientIp(req));
        // A hidden field people never see: bots that fill it get the same answer, and nothing is saved.
        const { website, captcha: token, ...fields } = body;
        if (!website) {
          await checkCaptcha(req, { captcha: token });
          await store.createInquiry(fields);
        }
        return send(res, 201, { status: 'received' });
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
      return await handleSeller(req, res, a, path, method, body);
    } catch (error) {
      if (!error.status) console.error(`Portal error on ${req.method} ${req.url?.split('?')[0]}: ${error.message}`);
      if (!res.headersSent) send(res, error.status || 500, { error: error.status ? error.message : 'Something went wrong. Please try again.' });
    }
  }

  return { handler, core, production, publicOrigin, port, close: () => core.close() };
}
