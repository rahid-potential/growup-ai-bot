#!/usr/bin/env node
import { randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.mjs';

const app = await createApp({ dataKey: randomBytes(32).toString('base64'), rateLimit: 500 });
try {
  const seller = await app.store.createTenant({ name: 'GrowUp Demo Clothing', delivery_fee_minor: 6000 });
  const otherSeller = await app.store.createTenant({ name: 'Separate Demo Shop' });
  await app.store.upsertProduct(seller.tenant.id, {
    sku: 'TSHIRT-BLK-M', name: 'Cotton T-shirt', variant: 'Black / M',
    price_minor: 65000, stock: 3,
    keywords: ['tshirt', 't shirt', 'black', 'kalo', 'টি শার্ট', 'কালো'],
  });
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function api(path, token, body, expected = 200) {
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json();
    assert.equal(response.status, expected, result.error || path);
    return result;
  }
  console.log('GROWUP AI — LOCAL WORKING DEMO');
  console.log('Fictional shop and customer. No external AI, Facebook, payment or courier calls.\n');
  const conversation = await api('/api/conversations', seller.token, { language: 'en' }, 201);
  async function say(text) {
    console.log(`Customer: ${text}`);
    const result = await api('/api/chat', conversation.token, { message_id: randomUUID(), text });
    console.log(`Bot: ${result.reply || '[Paused for seller]'}\n`);
    return result;
  }
  await say('kalo t shirt price');
  await say('/buy TSHIRT-BLK-M 1');
  await say('Nila Demo');
  await say('01700000000');
  await say('Demo House 1, Example Road, Dhaka');
  const request = await say('/confirm');
  assert.ok(request.order_id, 'An order request should be created.');
  const listed = await api('/api/orders', seller.token);
  const order = listed.orders.find((o) => o.id === request.order_id);
  assert.equal(order.total_minor, 71000);
  console.log('Seller receives a pending request for BDT 710.00, including delivery.');
  const approval = await api(`/api/orders/${request.order_id}/confirm`, seller.token, {});
  assert.equal(approval.order.status, 'confirmed');
  await api(`/api/orders/${request.order_id}/confirm`, seller.token, {});
  assert.equal((await app.store.listProducts(seller.tenant.id))[0].stock, 2);
  console.log('Seller approves. Stock changes from 3 to 2. Repeated approval does not deduct again.\n');
  await say('/orders');
  await api(`/api/orders/${request.order_id}/confirm`, otherSeller.token, {}, 404);
  console.log('Separate seller cannot access this order (404).\n');
  await say('/human');
  const paused = await say('Please help with delivery.');
  assert.equal(paused.reply, null);
  await api(`/api/conversations/${conversation.conversation_id}/reply`, seller.token, { text: 'Hello, I will help with your delivery question.' });
  const inbox = await api('/api/messages', conversation.token);
  assert.ok(inbox.messages.some((m) => m.text === 'Hello, I will help with your delivery question.'));
  console.log('Seller reply appears in the customer conversation.');
  console.log('Demo passed: purchase request, seller approval, stock, isolation and handoff.');
} catch (error) {
  console.error(`Demo failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await app.close();
}
