import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createPortal } from '../web/portal.mjs';

const HOST = 'portal-test.example', ORIGIN = `https://${HOST}`;

// Production-mode portal (HTTPS host/origin rules, __Host- cookies) on an in-memory database.
async function portalFixture(t) {
  const adminPassword = randomBytes(12).toString('base64url');
  const env = { NODE_ENV: 'production', PUBLIC_URL: ORIGIN, DATA_KEY: randomBytes(32).toString('base64'),
    ADMIN_EMAIL: 'admin@portal-test.example', ADMIN_PASSWORD: adminPassword };
  const mail = []; // emails the portal "sent"
  const portal = await createPortal(env, { database: {}, mailer: async message => { mail.push(message); } });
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
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text || '{}'), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
  const login = (email, password) => call('/auth/login', { body: { email, password } });
  return { call, login, mail, adminEmail: env.ADMIN_EMAIL, adminPassword };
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
