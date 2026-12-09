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
  const portal = await createPortal(env, { database: {} });
  const server = createServer(portal.handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.close(); await portal.close(); });
  const port = server.address().port;
  const call = (path, { body, cookie } = {}) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = request({ host: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', headers: { Host: HOST,
      ...(data ? { Origin: ORIGIN, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      ...(cookie ? { Cookie: cookie } : {}) } }, res => {
      let text = ''; res.on('data', d => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text || '{}'), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
  const login = (email, password) => call('/auth/login', { body: { email, password } });
  return { call, login, adminEmail: env.ADMIN_EMAIL, adminPassword };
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
