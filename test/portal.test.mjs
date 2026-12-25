import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createPortal } from '../web/portal.mjs';

const HOST = 'portal-test.example', ORIGIN = `https://${HOST}`;

// Production-mode portal (HTTPS host/origin rules, __Host- cookies) on an in-memory database.
async function portalFixture(t, { extraEnv = {}, graphFetch, aiFetch, captchaFetch } = {}) {
  const adminPassword = randomBytes(12).toString('base64url');
  const env = { NODE_ENV: 'production', PUBLIC_URL: ORIGIN, DATA_KEY: randomBytes(32).toString('base64'),
    ADMIN_EMAIL: 'admin@portal-test.example', ADMIN_PASSWORD: adminPassword, ...extraEnv };
  const mail = []; // emails the portal "sent"
  const portal = await createPortal(env, { database: {}, graphFetch, aiFetch, captchaFetch, mailer: async message => { mail.push(message); } });
  const server = createServer(portal.handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.close(); await portal.close(); });
  const port = server.address().port;
  const call = (path, { body, cookie, method } = {}) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const verb = method || (data ? 'POST' : 'GET');
    const req = request({ host: '127.0.0.1', port, path, method: verb, headers: { Host: HOST,
      ...(verb !== 'GET' ? { Origin: ORIGIN } : {}),
      ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      ...(cookie ? { Cookie: cookie } : {}) } }, res => {
      let text = ''; res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text || '{}'), cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
        location: res.headers.location }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
  const login = (email, password) => call('/auth/login', { body: { email, password } });
  // Plain GET for HTML pages, with the same Host header the portal expects.
  const page = path => new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers: { Host: HOST } }, res => {
      let text = ''; res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], csp: res.headers['content-security-policy'], text }));
    }).on('error', reject).end();
  });
  return { call, page, login, mail, portal, adminEmail: env.ADMIN_EMAIL, adminPassword };
}

test('signed-in users change their own password; other sessions are signed out', async (t) => {
  const f = await portalFixture(t);
  const here = (await f.login(f.adminEmail, f.adminPassword)).cookie;
  const elsewhere = (await f.login(f.adminEmail, f.adminPassword)).cookie;
  const next = 'brand-new-admin-password';
  assert.equal((await f.call('/auth/password', { body: { current_password: 'wrong-password-1', new_password: next } })).status, 401, 'requires sign-in');
  assert.equal((await f.call('/auth/password', { cookie: here, body: { current_password: 'wrong-password-1', new_password: next } })).status, 401);
  assert.equal((await f.call('/auth/password', { cookie: here, body: { current_password: f.adminPassword, new_password: 'short' } })).status, 400);
  assert.equal((await f.call('/auth/password', { cookie: here, body: { current_password: f.adminPassword, new_password: f.adminPassword } })).status, 400);
  assert.equal((await f.call('/auth/password', { cookie: here, body: { current_password: f.adminPassword, new_password: next } })).status, 200);
  assert.equal((await f.call('/auth/me', { cookie: here })).status, 200, 'this browser stays signed in');
  assert.equal((await f.call('/auth/me', { cookie: elsewhere })).status, 401, 'other devices are signed out');
  assert.equal((await f.login(f.adminEmail, f.adminPassword)).status, 401, 'old password no longer works');
  assert.equal((await f.login(f.adminEmail, next)).status, 200);
});

test('signed-in users change their sign-in email; sellers keep working afterwards', async (t) => {
  const f = await portalFixture(t);
  const password = 'seller-password-123';
  const reg = await f.call('/auth/register', { body: { name: 'Email Shop', email: 'old@shop.example', password } });
  assert.equal(reg.status, 200);
  const cookie = reg.cookie;
  await f.call('/auth/register', { body: { name: 'Other', email: 'taken@shop.example', password } });
  assert.equal((await f.call('/auth/email', { cookie, body: { current_password: 'wrong-password-1', new_email: 'new@shop.example' } })).status, 401);
  assert.equal((await f.call('/auth/email', { cookie, body: { current_password: password, new_email: 'not-an-email' } })).status, 400);
  assert.equal((await f.call('/auth/email', { cookie, body: { current_password: password, new_email: 'taken@shop.example' } })).status, 409);
  const changed = await f.call('/auth/email', { cookie, body: { current_password: password, new_email: 'New@Shop.example' } });
  assert.equal(changed.status, 200);
  assert.equal(changed.json.email, 'new@shop.example');
  assert.equal((await f.call('/auth/me', { cookie })).json.email, 'new@shop.example', 'session moved to the new email');
  // The seller's encrypted API credential was re-encrypted: seller features still work.
  const product = { sku: 'TEE-1', name: 'Tee', variant: 'M', price_minor: 45000, stock: 2, keywords: ['tee'] };
  assert.equal((await f.call('/api/products', { cookie, body: product })).status, 201);
  assert.equal((await f.login('old@shop.example', password)).status, 401, 'old email no longer signs in');
  const again = await f.login('new@shop.example', password);
  assert.equal(again.status, 200);
  assert.equal((await f.call('/api/products', { cookie: again.cookie })).json.products.length, 1);
  const admin = (await f.login(f.adminEmail, f.adminPassword)).cookie;
  const emails = (await f.call('/admin/accounts', { cookie: admin })).json.accounts.map(a => a.email);
  assert.ok(emails.includes('new@shop.example') && !emails.includes('old@shop.example'));
});

test('admin manages payment methods; sellers see the shown ones with details and note, and pay with them', async (t) => {
  const f = await portalFixture(t);
  const admin = (await f.login(f.adminEmail, f.adminPassword)).cookie;
  const reg = await f.call('/auth/register', { body: { name: 'Pay Shop', email: 'pay@shop.example', password: 'seller-password-1' } });
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  const seller = reg.cookie;
  assert.equal((await f.call('/admin/payment-methods', { cookie: seller })).status, 404, 'sellers cannot see admin routes');
  const bkash = await f.call('/admin/payment-methods', { cookie: admin, body: { kind: 'mobile', name: 'bKash', account_number: '01711111111', note: 'Send Money only' } });
  assert.equal(bkash.status, 200, JSON.stringify(bkash.json));
  const bank = await f.call('/admin/payment-methods', { cookie: admin, body: { kind: 'bank', name: 'BRAC Bank', account_name: 'GrowUp AI', account_number: '1501200000001', branch: 'Gulshan', district: 'Dhaka', note: 'Write your shop name as reference' } });
  assert.equal(bank.status, 200, JSON.stringify(bank.json));
  await f.call('/admin/payment-methods', { cookie: admin, body: { kind: 'mobile', name: 'Upay', account_number: '01733333333', active: false } });
  const sub = await f.call('/portal/subscription', { cookie: seller });
  assert.deepEqual(sub.json.payment_methods.map(m => m.name), ['bKash', 'BRAC Bank'], 'hidden methods are not shown');
  const shown = sub.json.payment_methods[1];
  assert.deepEqual([shown.account_name, shown.account_number, shown.branch, shown.district, shown.note],
    ['GrowUp AI', '1501200000001', 'Gulshan', 'Dhaka', 'Write your shop name as reference']);
  const paid = await f.call('/portal/subscription/request', { cookie: seller, body: { plan: 'basic', method_id: shown.id, sender: 'Pay Shop A/C 99', trx_id: 'BRAC-77812' } });
  assert.equal(paid.status, 201, JSON.stringify(paid.json));
  const pending = (await f.call('/admin/payments?status=pending', { cookie: admin })).json.payments;
  assert.equal(pending[0].method, 'BRAC Bank');
  assert.equal((await f.call(`/admin/payment-methods/${bank.json.method.id}`, { cookie: admin, method: 'DELETE' })).status, 200);
  assert.deepEqual((await f.call('/portal/subscription', { cookie: seller })).json.payment_methods.map(m => m.name), ['bKash']);
});

test('forgot password: a 6-digit code by email, then a new password; wrong codes and unknown emails get nowhere', async (t) => {
  const f = await portalFixture(t);
  const email = 'forgot@shop.example', first = 'first-seller-password';
  const signedIn = (await f.call('/auth/register', { body: { name: 'Forgot Shop', email, password: first } })).cookie;

  // An unknown email gets the same answer and no email.
  const unknown = await f.call('/auth/forgot', { body: { email: 'nobody@shop.example' } });
  assert.equal(unknown.status, 200);
  assert.equal(f.mail.length, 0);
  assert.equal((await f.call('/auth/forgot', { body: { email: 'not-an-email' } })).status, 400);

  const sent = await f.call('/auth/forgot', { body: { email: 'Forgot@Shop.example ' } });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.message, unknown.json.message);
  assert.equal(f.mail.length, 1);
  assert.equal(f.mail[0].to, email);
  const code = /(\d{6})/.exec(f.mail[0].text)[1];
  // Asking again within a minute does not send another email; the first code still works.
  await f.call('/auth/forgot', { body: { email } });
  assert.equal(f.mail.length, 1);

  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await f.call('/auth/forgot/verify', { body: { email, code: wrong } })).status, 400);
  assert.equal((await f.call('/auth/forgot/reset', { body: { email, reset_token: 'guess', new_password: 'another-password-1' } })).status, 400, 'no reset without a confirmed code');
  const verified = await f.call('/auth/forgot/verify', { body: { email, code } });
  assert.equal(verified.status, 200, JSON.stringify(verified.json));
  assert.equal((await f.call('/auth/forgot/verify', { body: { email, code } })).status, 400, 'a code works once');
  assert.equal((await f.call('/auth/forgot/reset', { body: { email, reset_token: verified.json.reset_token, new_password: 'short' } })).status, 400);
  const next = 'brand-new-seller-password';
  assert.equal((await f.call('/auth/forgot/reset', { body: { email, reset_token: verified.json.reset_token, new_password: next } })).status, 200);
  assert.equal((await f.call('/auth/me', { cookie: signedIn })).status, 401, 'every device is signed out');
  assert.equal((await f.login(email, first)).status, 401);
  assert.equal((await f.login(email, next)).status, 200);
  assert.equal((await f.call('/auth/forgot/reset', { body: { email, reset_token: verified.json.reset_token, new_password: 'third-password-123' } })).status, 400, 'a reset works once');
});

test('forgot password: five wrong codes end the code', async (t) => {
  const f = await portalFixture(t);
  await f.call('/auth/forgot', { body: { email: f.adminEmail } });
  const code = /(\d{6})/.exec(f.mail[0].text)[1];
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 4; i++) assert.equal((await f.call('/auth/forgot/verify', { body: { email: f.adminEmail, code: wrong } })).status, 400);
  const fifth = await f.call('/auth/forgot/verify', { body: { email: f.adminEmail, code: wrong } });
  assert.match(fifth.json.error, /Too many wrong codes/);
  assert.equal((await f.call('/auth/forgot/verify', { body: { email: f.adminEmail, code } })).status, 400, 'even the right code no longer works');
});

// A pretend Facebook Graph API: the login code gives two Pages; subscribe/unsubscribe calls are recorded.
function fakeFacebook() {
  const calls = [];
  const fetch = async (url, options) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, method: options.method, query: Object.fromEntries(u.searchParams), auth: options.headers.Authorization });
    if (u.pathname.endsWith('/oauth/access_token')) {
      if (u.searchParams.get('code') === 'bad-code') return new Response(JSON.stringify({ error: { message: 'Invalid code' } }), { status: 400 });
      return new Response(JSON.stringify({ access_token: u.searchParams.get('fb_exchange_token') ? 'long-user-token-000000000000' : 'short-user-token-00000000000' }));
    }
    if (u.pathname.endsWith('/me/accounts')) return new Response(JSON.stringify({ data: [
      { id: '800000001', name: 'Rahim Fashion', access_token: 'page-token-rahim-fashion-0000', tasks: ['MESSAGING', 'ANALYZE'] },
      { id: '800000002', name: 'Rahim Gadgets', access_token: 'page-token-rahim-gadgets-0000', tasks: ['MANAGE'] },
      { id: '800000003', name: 'Only analytics', access_token: 'page-token-analytics-only-000', tasks: ['ANALYZE'] },
    ] }));
    if (u.pathname.endsWith('/subscribed_apps')) return new Response(JSON.stringify({ success: true }));
    return new Response('{}', { status: 404 });
  };
  return { calls, fetch };
}
const FB_ENV = { MESSENGER_APP_ID: '1234567890', MESSENGER_APP_SECRET: 'a'.repeat(32), MESSENGER_VERIFY_TOKEN: 'v'.repeat(32), MESSENGER_GRAPH_VERSION: 'v23.0' };

test('Facebook Page connection: login, choose a Page, one shop per Page, disconnect', async (t) => {
  const facebook = fakeFacebook();
  const f = await portalFixture(t, { extraEnv: FB_ENV, graphFetch: facebook.fetch });
  const seller = (await f.call('/auth/register', { body: { name: 'Rahim Shop', email: 'rahim@shop.example', password: 'seller-password-1' } })).cookie;
  const other = (await f.call('/auth/register', { body: { name: 'Other Shop', email: 'other@shop.example', password: 'seller-password-2' } })).cookie;
  assert.deepEqual((await f.call('/portal/messenger', { cookie: seller })).json, { facebook_ready: true, mode: 'dry-run', page: null, choices: null });

  // Start: a Facebook login address with our callback and a one-time state, plus a browser nonce cookie.
  const start = await f.call('/portal/messenger/start', { cookie: seller, body: {} });
  assert.equal(start.status, 200);
  const login = new URL(start.json.url);
  assert.equal(login.origin, 'https://www.facebook.com');
  assert.equal(login.searchParams.get('redirect_uri'), `${ORIGIN}/portal/messenger/callback`);
  assert.equal(login.searchParams.get('client_id'), '1234567890');
  assert.match(login.searchParams.get('scope'), /pages_messaging/);
  const state = login.searchParams.get('state');
  const nonce = start.cookie;
  assert.match(nonce, /^__Host-growup-fb=[a-f0-9]{64}$/);

  // Facebook sends the browser back (no session cookie: SameSite=Strict). Without the nonce (another browser) it fails.
  const noNonce = await f.call(`/portal/messenger/callback?state=${state}&code=good-code`);
  assert.equal(noNonce.status, 303);
  assert.equal(noNonce.location, '/?view=channels&facebook=expired');
  const back = await f.call(`/portal/messenger/callback?state=${state}&code=good-code`, { cookie: nonce });
  assert.equal(back.location, '/?view=channels&facebook=choose');
  assert.equal((await f.call(`/portal/messenger/callback?state=${state}&code=good-code`, { cookie: nonce })).location, '/?view=channels&facebook=expired', 'state works once');
  assert.ok(facebook.calls.some(c => c.query.client_secret === 'a'.repeat(32) && c.query.code === 'good-code'), 'code exchanged on the server');

  // The seller sees only Pages that can send messages, and never a token.
  const choosing = (await f.call('/portal/messenger', { cookie: seller })).json;
  assert.deepEqual(choosing.choices, [{ id: '800000001', name: 'Rahim Fashion' }, { id: '800000002', name: 'Rahim Gadgets' }]);
  assert.equal(JSON.stringify(choosing).includes('token'), false);
  assert.equal((await f.call('/portal/messenger/connect', { cookie: seller, body: { page_id: '800000003' } })).status, 400);
  assert.equal((await f.call('/portal/messenger/connect', { cookie: other, body: { page_id: '800000001' } })).status, 400, 'another shop cannot use this login');
  const connected = await f.call('/portal/messenger/connect', { cookie: seller, body: { page_id: '800000001' } });
  assert.equal(connected.status, 200, JSON.stringify(connected.json));
  assert.equal(connected.json.page.page_name, 'Rahim Fashion');
  const subscribe = facebook.calls.find(c => c.path === '/v23.0/800000001/subscribed_apps' && c.method === 'POST');
  assert.equal(subscribe.auth, 'Bearer page-token-rahim-fashion-0000');
  assert.equal(subscribe.query.subscribed_fields, 'messages');
  assert.match(subscribe.query.appsecret_proof, /^[a-f0-9]{64}$/);
  const now = (await f.call('/portal/messenger', { cookie: seller })).json;
  assert.equal(now.page.page_id, '800000001');
  assert.equal(now.choices, null);
  assert.equal(JSON.stringify(now).includes('token'), false);
  // The stored token is encrypted.
  const row = await f.portal.core.store.db.one("SELECT token_enc FROM messenger_pages WHERE page_id='800000001'");
  assert.equal(row.token_enc.includes('page-token'), false);

  // The other shop logs in with the same Facebook account and tries to take the Page: refused.
  const start2 = await f.call('/portal/messenger/start', { cookie: other, body: {} });
  const state2 = new URL(start2.json.url).searchParams.get('state');
  await f.call(`/portal/messenger/callback?state=${state2}&code=good-code`, { cookie: start2.cookie });
  assert.equal((await f.call('/portal/messenger/connect', { cookie: other, body: { page_id: '800000001' } })).status, 409);

  // The admin sees connected Pages; the seller disconnects (unsubscribed at Facebook).
  const admin = (await f.login(f.adminEmail, f.adminPassword)).cookie;
  const adminView = (await f.call('/admin/messenger', { cookie: admin })).json;
  assert.equal(adminView.webhook_url, `${ORIGIN}/webhooks/messenger`);
  assert.deepEqual(adminView.pages.map(p => [p.shop, p.page_name]), [['Rahim Shop', 'Rahim Fashion']]);
  assert.equal(JSON.stringify(adminView).includes('token_enc'), false);
  assert.equal((await f.call('/portal/messenger', { cookie: seller, method: 'DELETE' })).status, 200);
  assert.ok(facebook.calls.some(c => c.path === '/v23.0/800000001/subscribed_apps' && c.method === 'DELETE'));
  assert.equal((await f.call('/portal/messenger', { cookie: seller })).json.page, null);
});

test('Facebook connection: cancelled or failed logins, and a platform without the Facebook app', async (t) => {
  const facebook = fakeFacebook();
  const f = await portalFixture(t, { extraEnv: FB_ENV, graphFetch: facebook.fetch });
  const seller = (await f.call('/auth/register', { body: { name: 'Cancel Shop', email: 'cancel@shop.example', password: 'seller-password-1' } })).cookie;
  let s = await f.call('/portal/messenger/start', { cookie: seller, body: {} });
  let state = new URL(s.json.url).searchParams.get('state');
  assert.equal((await f.call(`/portal/messenger/callback?state=${state}&error=access_denied`, { cookie: s.cookie })).location, '/?view=channels&facebook=cancelled');
  s = await f.call('/portal/messenger/start', { cookie: seller, body: {} });
  state = new URL(s.json.url).searchParams.get('state');
  assert.equal((await f.call(`/portal/messenger/callback?state=${state}&code=bad-code`, { cookie: s.cookie })).location, '/?view=channels&facebook=failed');
  assert.equal((await f.call('/portal/messenger/callback?state=' + 'f'.repeat(64) + '&code=x', { cookie: s.cookie })).location, '/?view=channels&facebook=expired');
  assert.equal((await f.call('/portal/messenger/connect', { cookie: seller, body: { page_id: '800000001' } })).status, 400);

  const plain = await portalFixture(t);
  const seller2 = (await plain.call('/auth/register', { body: { name: 'No FB Shop', email: 'nofb@shop.example', password: 'seller-password-1' } })).cookie;
  assert.equal((await plain.call('/portal/messenger', { cookie: seller2 })).json.facebook_ready, false);
  assert.equal((await plain.call('/portal/messenger/start', { cookie: seller2, body: {} })).status, 503);
});

test('sellers can send a test Messenger message without Facebook set up', async (t) => {
  const f = await portalFixture(t);
  const seller = (await f.call('/auth/register', { body: { name: 'Sim Shop', email: 'sim@shop.example', password: 'seller-password-1' } })).cookie;
  assert.equal((await f.call('/portal/messenger/test', { body: { text: 'hi' } })).status, 401);
  const r = await f.call('/portal/messenger/test', { cookie: seller, body: { text: 'hi' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.reply_status, 'test');
  assert.ok(r.json.reply.length > 0);
  const again = await f.call('/portal/messenger/test', { cookie: seller, body: { text: '/catalog', sender_id: r.json.sender_id } });
  assert.equal(again.json.sender_id, r.json.sender_id);
});

test('admin AI providers: keys are write-only and encrypted; sellers control the moderator', async (t) => {
  const seen = [];
  const aiFetch = async (url, init) => {
    seen.push({ url, auth: init.headers.Authorization });
    if (init.headers.Authorization === 'Bearer sk-bad-key-0000000000') return new Response('{}', { status: 401 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  };
  const f = await portalFixture(t, { aiFetch });
  const admin = (await f.login(f.adminEmail, f.adminPassword)).cookie;
  const seller = (await f.call('/auth/register', { body: { name: 'AI Shop', email: 'ai@shop.example', password: 'seller-password-1' } })).cookie;
  assert.equal((await f.call('/admin/ai', { cookie: seller })).status, 404);

  assert.equal((await f.call('/admin/ai', { cookie: admin, body: { provider: 'openai', enabled: true } })).status, 400, 'no key yet');
  assert.equal((await f.call('/admin/ai', { cookie: admin, body: { provider: 'openai', api_key: 'sk-test-key-1234567890', enabled: true } })).status, 400, 'model needed');
  const saved = await f.call('/admin/ai', { cookie: admin, body: { provider: 'openai', api_key: 'sk-test-key-1234567890', model: 'gpt-test', position: 1, enabled: true } });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.provider.key_hint, '••••7890');
  const list = await f.call('/admin/ai', { cookie: admin });
  assert.equal(JSON.stringify(list.json).includes('sk-test-key'), false, 'the key is never returned');
  const row = await f.portal.core.store.db.one("SELECT key_enc FROM ai_providers WHERE provider='openai'");
  assert.equal(row.key_enc.includes('sk-test'), false, 'the key is encrypted');
  // Saving again without a key keeps the old key.
  await f.call('/admin/ai', { cookie: admin, body: { provider: 'openai', model: 'gpt-test-2', position: 1, enabled: true } });
  assert.equal((await f.call('/admin/ai', { cookie: admin })).json.providers.find(p => p.provider === 'openai').key_hint, '••••7890');

  const check = await f.call('/admin/ai/test', { cookie: admin, body: { provider: 'openai' } });
  assert.equal(check.json.ok, true);
  assert.equal(seen.at(-1).auth, 'Bearer sk-test-key-1234567890');
  await f.call('/admin/ai', { cookie: admin, body: { provider: 'openai', api_key: 'sk-bad-key-0000000000', model: 'gpt-test', position: 1, enabled: true } });
  const bad = await f.call('/admin/ai/test', { cookie: admin, body: { provider: 'openai' } });
  assert.deepEqual([bad.json.ok, bad.json.message], [false, 'Not working (first request): the API key was refused.']);

  // The seller sees the provider name (not the key) and can switch the moderator off and add notes.
  const mine = (await f.call('/portal/ai', { cookie: seller })).json;
  assert.deepEqual([mine.ai_moderator, mine.ai_ready, mine.providers], [true, true, ['ChatGPT (OpenAI)']]);
  const updated = await f.call('/portal/ai', { cookie: seller, body: { ai_moderator: false, instructions: 'Banglish e bhodro vabe kotha bolben.' } });
  assert.deepEqual(updated.json, { bot_enabled: true, ai_moderator: false, instructions: 'Banglish e bhodro vabe kotha bolben.' });
  assert.equal((await f.call('/portal/ai', { cookie: seller, body: { instructions: 'x'.repeat(1001) } })).status, 400);

  assert.equal((await f.call('/admin/ai/openai', { cookie: admin, method: 'DELETE' })).status, 200);
  const after = (await f.call('/admin/ai', { cookie: admin })).json.providers.find(p => p.provider === 'openai');
  assert.deepEqual([after.has_key, after.enabled], [false, false]);
  assert.equal((await f.call('/portal/ai', { cookie: seller })).json.ai_ready, false);
});

test('admin plans page: only the admin edits plans; sellers and visitors see the new plan', async (t) => {
  const f = await portalFixture(t);
  const admin = (await f.login(f.adminEmail, f.adminPassword)).cookie;
  const seller = (await f.call('/auth/register', { body: { name: 'Plan Shop', email: 'plan@shop.example', password: 'seller-password-1' } })).cookie;
  for (const [path, method, body] of [['/admin/plans', 'GET'], ['/admin/plans', 'POST', {}], ['/admin/plans/basic', 'POST', {}], ['/admin/plans/basic/settings', 'POST', {}]]) {
    assert.equal((await f.call(path, { cookie: seller, method, body })).status, 404, `${method} ${path} is admin only`);
  }
  const list = await f.call('/admin/plans', { cookie: admin });
  assert.deepEqual(list.json.plans.map(p => p.id), ['free', 'basic', 'pro']);
  const created = await f.call('/admin/plans', { cookie: admin, body: { name: 'Starter', price_minor: 19900, days: 15, ai_replies: 500, features: ['500 AI replies'] } });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const changed = await f.call('/admin/plans/pro', { cookie: admin, body: { name: 'Pro', price_minor: 99900, days: 30, ai_replies: 6000, features: [] } });
  assert.equal(changed.status, 200, JSON.stringify(changed.json));
  const sub = await f.call('/portal/subscription', { cookie: seller });
  assert.deepEqual(sub.json.plans.map(p => [p.id, p.price_minor]), [['free', 0], ['basic', 49900], ['pro', 99900], ['starter', 19900]]);
  assert.equal((await f.call('/public/plans')).json.plans.length, 4);
  assert.equal((await f.call('/admin/plans/starter/settings', { cookie: admin, body: { archived: true } })).status, 200);
  assert.equal((await f.call('/public/plans')).json.plans.length, 3);
});

test('public legal pages: Privacy Policy, Terms and Data Deletion are served without signing in', async (t) => {
  const f = await portalFixture(t);
  for (const [path, heading] of [['/privacy', 'Privacy Policy'], ['/terms', 'Terms of Service'], ['/data-deletion', 'Data Deletion']]) {
    const res = await f.page(path);
    assert.equal(res.status, 200, path);
    assert.match(res.type, /text\/html/);
    const html = res.text;
    assert.ok(html.includes(`<h1>${heading}</h1>`), path);
    assert.ok(html.includes('/privacy') && html.includes('/data-deletion'), 'links to each other');
  }
  assert.ok((await f.page('/data-deletion')).text.includes('Disconnect'));
  const { legalPage, supportEmail } = await import('../web/legal.mjs');
  assert.equal(supportEmail({ SUPPORT_EMAIL: 'help@growup.example' }), 'help@growup.example');
  assert.equal(supportEmail({ SUPPORT_EMAIL: '<script>@x.com' }), null);
  assert.ok(legalPage('/privacy', { email: 'help@growup.example' }).includes('mailto:help@growup.example'));
  assert.equal(legalPage('/privacy', {}).includes('mailto:'), false, 'no address until one is set');
  assert.equal(legalPage('/admin', {}), null);
});

test('website inquiries: visitors send a message, it is stored encrypted, the admin replies by email', async (t) => {
  const f = await portalFixture(t);
  const admin = (await f.login(f.adminEmail, f.adminPassword)).cookie;
  const seller = (await f.call('/auth/register', { body: { name: 'Inq Shop', email: 'inq@shop.example', password: 'seller-password-1' } })).cookie;
  const good = { name: 'Karim Ahmed', email: 'karim@customer.example', message: 'Do you support Instagram pages?' };
  for (const bad of [{ ...good, email: 'not-an-email' }, { ...good, email: 'a@b.com\nBcc: x@y.com' }, { ...good, message: 'short' }, { ...good, name: '' }, { ...good, extra: 1 }]) {
    assert.equal((await f.call('/public/inquiry', { body: bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await f.call('/public/inquiry', { body: { ...good, website: 'http://spam.example' } })).status, 201, 'bots get the same answer');
  assert.equal((await f.call('/public/inquiry', { body: good })).status, 201);

  const raw = await f.portal.core.store.db.one('SELECT * FROM inquiries');
  assert.equal(JSON.stringify(raw).includes('karim@customer.example'), false, 'stored encrypted');
  assert.equal((await f.call('/admin/inquiries', { cookie: seller })).status, 404, 'sellers cannot see inquiries');
  assert.equal((await f.call('/admin/inquiries')).status, 401);
  const list = await f.call('/admin/inquiries?status=new', { cookie: admin });
  assert.equal(list.json.inquiries.length, 1, 'the honeypot message was not saved');
  const id = list.json.inquiries[0].id;
  assert.deepEqual([list.json.inquiries[0].name, list.json.counts.new], ['Karim Ahmed', 1]);

  // Support email: admin setting, used on the legal pages, contact section and as reply-to.
  assert.equal((await f.call('/admin/settings', { cookie: admin, body: { support_email: 'nope' } })).status, 400);
  assert.equal((await f.call('/admin/settings', { cookie: seller, body: { support_email: 'x@y.com' } })).status, 404);
  assert.equal((await f.call('/admin/settings', { cookie: admin, body: { support_email: 'help@growup.example' } })).status, 200);
  assert.equal((await f.call('/public/contact')).json.support_email, 'help@growup.example');
  assert.ok((await f.page('/privacy')).text.includes('mailto:help@growup.example'));

  const sent = f.mail.length;
  const reply = await f.call(`/admin/inquiries/${id}/reply`, { cookie: admin, body: { message: 'Not yet, Instagram is coming soon.' } });
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  const email = f.mail.at(-1);
  assert.equal(f.mail.length, sent + 1);
  assert.deepEqual([email.to, email.replyTo, email.subject], ['karim@customer.example', 'help@growup.example', 'Re: Your message to GrowUp AI']);
  assert.ok(email.text.includes('Not yet, Instagram is coming soon.') && email.text.includes('> Do you support Instagram pages?'));
  assert.deepEqual([reply.json.inquiry.status, reply.json.inquiry.replies.length], ['replied', 1]);
  assert.equal((await f.call(`/admin/inquiries/${id}/status`, { cookie: admin, body: { status: 'closed' } })).json.inquiry.status, 'closed');
  assert.equal((await f.call(`/admin/inquiries/${id}`, { cookie: admin, method: 'DELETE' })).status, 200);
  assert.equal((await f.call(`/admin/inquiries/${id}`, { cookie: admin })).status, 404);

  // Too many messages from one address are refused.
  let limited = false;
  for (let i = 0; i < 8 && !limited; i++) limited = (await f.call('/public/inquiry', { body: good })).status === 429;
  assert.ok(limited, 'rate limited');
});

test('captcha: with Turnstile keys, sign-up, password reset and the contact form need a token Cloudflare accepts', async (t) => {
  const checks = [];
  let reachable = true;
  const captchaFetch = async (url, init) => {
    if (!reachable) throw new Error('offline');
    const form = new URLSearchParams(init.body);
    checks.push({ url, secret: form.get('secret'), token: form.get('response') });
    return new Response(JSON.stringify({ success: form.get('response') === 'good-token' }), { headers: { 'Content-Type': 'application/json' } });
  };
  const f = await portalFixture(t, { captchaFetch, extraEnv: { TURNSTILE_SITE_KEY: '0x4AAAAAAAtestsitekey', TURNSTILE_SECRET_KEY: 'secret-for-tests' } });
  assert.deepEqual((await f.call('/public/captcha')).json, { site_key: '0x4AAAAAAAtestsitekey' });
  assert.match((await f.page('/')).csp, /script-src 'self' https:\/\/challenges\.cloudflare\.com; frame-src 'self' https:\/\/challenges\.cloudflare\.com;/);

  const seller = { name: 'Captcha Shop', email: 'cap@shop.example', password: 'seller-password-1' };
  let r = await f.call('/auth/register', { body: seller });
  assert.equal(r.status, 400); assert.match(r.json.error, /I am human/);
  r = await f.call('/auth/register', { body: { ...seller, captcha: 'bad-token' } });
  assert.equal(r.status, 400); assert.match(r.json.error, /failed or expired/);
  r = await f.call('/auth/register', { body: { ...seller, captcha: 'good-token' } });
  assert.equal(r.status, 200);
  assert.equal(checks.at(-1).url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  assert.equal(checks.at(-1).secret, 'secret-for-tests');
  // Signing in does not ask for the check.
  assert.equal((await f.login(seller.email, seller.password)).status, 200);

  r = await f.call('/auth/forgot', { body: { email: seller.email } });
  assert.equal(r.status, 400);
  r = await f.call('/auth/forgot', { body: { email: seller.email, captcha: 'good-token' } });
  assert.equal(r.status, 200); assert.equal(f.mail.length, 1);

  const inquiry = { name: 'Karim', email: 'karim@customer.example', message: 'Instagram connect kora jabe?' };
  r = await f.call('/public/inquiry', { body: inquiry });
  assert.equal(r.status, 400);
  r = await f.call('/public/inquiry', { body: { ...inquiry, captcha: 'good-token' } });
  assert.equal(r.status, 201);
  const admin = (await f.login('admin@portal-test.example', f.adminPassword)).cookie;
  assert.equal((await f.call('/admin/inquiries?status=new', { cookie: admin })).json.inquiries.length, 1);

  // If Cloudflare cannot be reached, the request is refused, not let through.
  reachable = false;
  r = await f.call('/public/inquiry', { body: { ...inquiry, captcha: 'good-token' } });
  assert.equal(r.status, 503);
  assert.equal((await f.call('/admin/inquiries?status=new', { cookie: admin })).json.inquiries.length, 1);
});

test('captcha is off without both keys; sign-ups from one address are limited', async (t) => {
  const f = await portalFixture(t, { extraEnv: { TURNSTILE_SITE_KEY: '0x4AAAAAAAtestsitekey' } });
  assert.deepEqual((await f.call('/public/captcha')).json, { site_key: '' });
  assert.doesNotMatch((await f.page('/')).csp, /cloudflare/);
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    statuses.push((await f.call('/auth/register', { body: { name: `Shop ${i}`, email: `shop${i}@many.example`, password: 'seller-password-1' } })).status);
  }
  assert.deepEqual(statuses, [...Array(10).fill(200), 429]);
});

test('seller offers: only the seller manages them; orders get the offer and the database re-checks the discount', async (t) => {
  const f = await portalFixture(t);
  const seller = (await f.call('/auth/register', { body: { name: 'Offer Shop', email: 'offer@shop.example', password: 'seller-password-1' } })).cookie;
  const other = (await f.call('/auth/register', { body: { name: 'Other Shop', email: 'other-offer@shop.example', password: 'seller-password-1' } })).cookie;
  assert.equal((await f.call('/api/products', { cookie: seller, body: { sku: 'TEE-1', name: 'Tee', variant: 'M', price_minor: 50000, stock: 5, keywords: ['tee'] } })).status, 201);
  const now = Date.now();
  const eid = { name: 'Eid Offer', kind: 'percent', value: 10, skus: [], min_order_minor: 0, code: '', starts_at: now - 60000, ends_at: now + 86400000, active: true };

  assert.equal((await f.call('/portal/offers', { body: eid })).status, 401);
  for (const [bad, error] of [[{ value: 95 }, /1 to 90/], [{ kind: 'amount', value: 50 }, /at least 1 taka/], [{ ends_at: now - 120000 }, /end after it starts|already past/],
    [{ skus: ['NOPE'] }, /catalogue/], [{ code: 'a b' }, /Coupon code/], [{ name: 'x' }, /offer name/i], [{ ends_at: now + 400 * 86400000 }, /one year/]]) {
    const r = await f.call('/portal/offers', { cookie: seller, body: { ...eid, ...bad } });
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.match(r.json.error, error);
  }
  const created = await f.call('/portal/offers', { cookie: seller, body: eid });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.offer.id;
  assert.equal((await f.call('/portal/offers', { cookie: seller, body: { ...eid, name: 'VIP', code: 'vip20', value: 20 } })).json.offer.code, 'VIP20');
  assert.equal((await f.call('/portal/offers', { cookie: seller, body: { ...eid, name: 'VIP 2', code: 'VIP20' } })).status, 409, 'codes are unique per shop');
  // Another seller cannot see, change or delete them.
  assert.equal((await f.call('/portal/offers', { cookie: other })).json.offers.length, 0);
  assert.equal((await f.call(`/portal/offers/${id}`, { cookie: other, body: { ...eid, value: 90 } })).status, 404);
  assert.equal((await f.call(`/portal/offers/${id}`, { cookie: other, method: 'DELETE' })).status, 404);
  const list = await f.call('/portal/offers', { cookie: seller });
  assert.equal(list.json.offers.length, 2); assert.equal(list.json.products[0].sku, 'TEE-1');

  // A customer orders through the rule-based bot with the coupon: the order is saved with the discount.
  let r = await f.call('/portal/messenger/test', { cookie: seller, body: { text: '/catalog' } });
  assert.match(r.json.reply, /BDT 500\.00 → BDT 450\.00 \(Eid Offer\)/);
  const sender = r.json.sender_id;
  for (const text of ['/buy TEE-1 2 VIP20', 'Karim Ahmed', '01712345678', 'House 1, Road 2, Mirpur, Dhaka']) {
    r = await f.call('/portal/messenger/test', { cookie: seller, body: { text, sender_id: sender } });
  }
  assert.match(r.json.reply, /Offer \(VIP\): -BDT 200\.00/);
  r = await f.call('/portal/messenger/test', { cookie: seller, body: { text: '/confirm', sender_id: sender } });
  assert.match(r.json.reply, /submitted/);
  const [order] = (await f.call('/api/orders', { cookie: seller })).json.orders;
  assert.deepEqual([order.offer_name, Number(order.discount_minor), Number(order.total_minor)], ['VIP', 20000, 100000 + Number(order.delivery_fee_minor) - 20000]);

  // A forged order action with a bigger discount is refused by the database.
  const store = f.portal.core.store;
  const tenantId = order.tenant_id, conversationId = order.conversation_id;
  const forged = { type: 'create_order', sku: 'TEE-1', quantity: 1, customer: { name: 'Karim Ahmed', phone: '01712345678', address: 'House 1, Road 2, Mirpur, Dhaka' },
    unit_price_minor: 50000, delivery_fee_minor: Number(order.delivery_fee_minor), code: '', discount_minor: 40000, delivery_discount_minor: 0 };
  await assert.rejects(store.createOrderRequest(tenantId, conversationId, forged), { status: 409 });
  // Once the seller turns the offer off, the same discount is refused too.
  const { id: _id, ...eidSaved } = list.json.offers.find(o => o.id === id);
  assert.equal((await f.call(`/portal/offers/${id}`, { cookie: seller, body: { ...eidSaved, active: false } })).json.offer.active, false);
  await assert.rejects(store.createOrderRequest(tenantId, conversationId, { ...forged, discount_minor: 5000 }), { status: 409 });
  assert.equal((await store.createOrderRequest(tenantId, conversationId, { ...forged, discount_minor: 0 })).discount_minor, 0);
  assert.equal((await f.call(`/portal/offers/${id}`, { cookie: seller, method: 'DELETE' })).status, 200);
  assert.equal((await f.call('/portal/offers', { cookie: seller })).json.offers.length, 1);
});

test('bot replies switch: off means no automatic reply for the whole shop; sellers can take over one chat', async (t) => {
  const f = await portalFixture(t);
  const seller = (await f.call('/auth/register', { body: { name: 'Switch Shop', email: 'switch@shop.example', password: 'seller-password-1' } })).cookie;
  const other = (await f.call('/auth/register', { body: { name: 'Other Switch', email: 'other-switch@shop.example', password: 'seller-password-1' } })).cookie;
  assert.equal((await f.call('/portal/ai', { cookie: seller })).json.bot_enabled, true, 'on by default');
  assert.equal((await f.call('/portal/ai', { cookie: seller, body: { bot_enabled: 'no' } })).status, 400);

  assert.equal((await f.call('/portal/ai', { cookie: seller, body: { bot_enabled: false } })).json.bot_enabled, false);
  assert.equal((await f.call('/portal/ai', { cookie: other })).json.bot_enabled, true, 'only this shop is off');
  let r = await f.call('/portal/messenger/test', { cookie: seller, body: { text: 'hi' } });
  assert.equal(r.status, 200); assert.equal(r.json.reply, null);
  const sender = r.json.sender_id;
  assert.ok((await f.call('/portal/messenger/test', { cookie: other, body: { text: 'hi' } })).json.reply, 'the other shop still answers');
  // The message is kept for the seller.
  const [conversation] = (await f.call('/api/conversations', { cookie: seller })).json.conversations;
  const messages = (await f.call(`/api/conversations/${conversation.id}/messages`, { cookie: seller })).json.messages;
  assert.deepEqual(messages.map(m => [m.role, m.text]), [['customer', 'hi']]);
  // Settings saved elsewhere keep the switch as it is.
  assert.equal((await f.call('/portal/ai', { cookie: seller, body: { instructions: 'Be polite.' } })).json.bot_enabled, false);

  assert.equal((await f.call('/portal/ai', { cookie: seller, body: { bot_enabled: true } })).json.bot_enabled, true);
  r = await f.call('/portal/messenger/test', { cookie: seller, body: { text: 'hi', sender_id: sender } });
  assert.ok(r.json.reply, 'answers again once turned on');

  // Take over one chat: the bot is quiet there, other chats still get replies, Resume bot gives it back.
  assert.equal((await f.call(`/api/conversations/${conversation.id}/takeover`, { cookie: other, body: {} })).status, 404, 'not another shop\'s chat');
  assert.equal((await f.call(`/api/conversations/${conversation.id}/takeover`, { cookie: seller, body: {} })).json.status, 'taken_over');
  r = await f.call('/portal/messenger/test', { cookie: seller, body: { text: '/catalog', sender_id: sender } });
  assert.equal(r.json.reply, null, 'quiet in the chat the seller took over');
  assert.ok((await f.call('/portal/messenger/test', { cookie: seller, body: { text: 'hi' } })).json.reply, 'a different customer still gets the bot');
  assert.equal((await f.call(`/api/conversations/${conversation.id}/resume`, { cookie: seller, body: {} })).json.status, 'resumed');
  assert.ok((await f.call('/portal/messenger/test', { cookie: seller, body: { text: 'hi', sender_id: sender } })).json.reply);
});
