import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createApp } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';
import { createServer } from 'node:net';

const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

// Exercises the production (Supabase) code path: the `pg` driver over the real Postgres wire protocol.
// The test server accepts one connection, so the pool is limited to 1: any query that escaped its
// transaction onto a second connection would deadlock here.
test('Postgres wire protocol (pg driver): schema, BYTEA/BIGINT, idempotency, locking, RLS, key check', async (t) => {
  const port = await freePort();
  const pglite = await PGlite.create();
  const server = new PGLiteSocketServer({ db: pglite, port, host: '127.0.0.1' });
  await server.start();
  t.after(async () => { await server.stop(); await pglite.close(); });
  const url = `postgres://postgres:x@127.0.0.1:${port}/postgres`;
  const database = { url, poolMax: 1 };
  const key = randomBytes(32).toString('base64');
  const app = await createApp({ database, dataKey: key, rateLimit: 10000 });
  const s = app.store;
  assert.equal(s.db.kind, 'postgres');
  const seller = await s.createTenant({ name: 'Wire Shop' });
  await s.upsertProduct(seller.tenant.id, { sku: 'TSHIRT-BLK-M', name: 'Cotton T-shirt', variant: 'Black / M', price_minor: 65000, stock: 1, keywords: ['tshirt', 'black'] });
  await s.setProductImage(seller.tenant.id, 'TSHIRT-BLK-M', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.deepEqual((await s.productImage(seller.tenant.id, 'TSHIRT-BLK-M')).data, Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'BYTEA round trip');
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (path, token, body) => { const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json() }; };
  async function order() {
    const c = (await call('/api/conversations', seller.token, { language: 'en' })).data;
    let last;
    for (const text of ['black tshirt', '/buy TSHIRT-BLK-M 1', 'Nila Demo', '01700000000', 'Demo House 1, Example Road, Dhaka', '/confirm']) {
      last = await call('/api/chat', c.token, { message_id: randomUUID(), text });
      assert.equal(last.status, 200, JSON.stringify(last.data));
    }
    assert.ok(last.data.order_id);
    return [c, last.data.order_id];
  }
  const [c1, o1] = await order();
  const [, o2] = await order();
  const replayId = randomUUID();
  const replays = await Promise.all([1, 2, 3].map(() => call('/api/chat', c1.token, { message_id: replayId, text: '/orders' })));
  assert.ok(replays.every(r => r.status === 200 && r.data.reply === replays[0].data.reply), 'replayed message id is idempotent');
  const decisions = await Promise.all([o1, o2].map(id => call(`/api/orders/${id}/confirm`, seller.token, {})));
  assert.deepEqual(decisions.map(d => d.status).sort(), [200, 409], 'parallel approvals cannot oversell (stock 1)');
  assert.equal((await s.listProducts(seller.tenant.id))[0].stock, 0);
  const history = await s.messages(seller.tenant.id, c1.conversation_id);
  assert.equal(history[0].text, 'black tshirt', 'message order kept (BIGSERIAL)');
  const sub = await s.subscription(seller.tenant.id);
  assert.equal(typeof sub.ai_used, 'number');
  await s.setPlan(seller.tenant.id, 'pro', 30);
  assert.equal(typeof (await s.subscription(seller.tenant.id)).expires_at, 'number', 'BIGINT parsed as number');
  const nagad = await s.savePaymentMethod({ kind: 'mobile', name: 'Nagad', account_number: '01811111110' });
  const pay = await s.requestPayment(seller.tenant.id, { plan: 'basic', method_id: nagad.id, trx_id: 'WIRE12345', sender: '01811111111' });
  const both = await Promise.allSettled([s.decidePayment(pay.id, 'approve'), s.decidePayment(pay.id, 'approve')]);
  assert.deepEqual(both.map(b => b.status).sort(), ['fulfilled', 'rejected'], 'payment approved exactly once');
  assert.deepEqual(await s.sellerStats(seller.tenant.id), { products: 1, orders: 2, conversations: 2 });
  const rls = await s.db.all("SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='growup' AND c.relkind='r' AND NOT c.relrowsecurity");
  assert.deepEqual(rls, [], 'row-level security on every table');
  await app.close();
  // Reopen: same key works and data persisted; wrong key is refused.
  await new Promise(r => setTimeout(r, 800));
  const again = await createStore(database, key);
  assert.equal((await again.listOrders(seller.tenant.id)).length, 2);
  await again.close();
  await new Promise(r => setTimeout(r, 800));
  await assert.rejects(() => createStore(database, randomBytes(32).toString('base64')), /DATA_KEY does not match/);});
