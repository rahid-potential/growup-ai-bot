import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  verifyMessengerSignature, verifyMessengerChallenge, parseMessengerEvents, sendMessengerReply,
} from '../src/messenger.mjs';

const pageId = '123456789012345';
const senderId = '987654321098765';
const secret = 'test-only-app-secret-not-a-live-credential';
const makeEvent = (changes = {}) => ({
  sender: { id: senderId }, recipient: { id: pageId }, timestamp: 1796817600000,
  message: { mid: 'm_test_001', text: 'কালো টি-শার্টের দাম কত?' }, ...changes,
});
const payload = events => Buffer.from(JSON.stringify({ object: 'page', entry: [{ id: pageId, messaging: events }] }));
const sign = raw => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;

test('signature authenticates exact raw bytes, including Bangla and whitespace', () => {
  const raw = payload([makeEvent()]);
  const signature = sign(raw);
  assert.equal(verifyMessengerSignature(raw, signature, secret), true);
  assert.equal(verifyMessengerSignature(Buffer.concat([raw, Buffer.from(' ')]), signature, secret), false);
  assert.equal(verifyMessengerSignature(raw, signature, `${secret}-wrong`), false);
  assert.equal(verifyMessengerSignature(raw.toString(), signature, secret), false);
  for (const invalid of ['', null, undefined, 'sha1=1234', 'sha256=00', `sha256=${'x'.repeat(64)}`]) {
    assert.equal(verifyMessengerSignature(raw, invalid, secret), false);
  }
});

test('signatures do not pretend to prevent replay; normalized provider ID remains stable', () => {
  const raw = payload([makeEvent()]);
  assert.equal(verifyMessengerSignature(raw, sign(raw), secret), true);
  assert.equal(verifyMessengerSignature(raw, sign(raw), secret), true);
  const first = parseMessengerEvents(raw, { pageId });
  const replay = parseMessengerEvents(raw, { pageId });
  assert.deepEqual(replay, first);
  assert.equal(first[0].provider_event_id, 'm_test_001');
});

test('verification challenge requires exact mode, secure token, single parameters and bounded challenge', () => {
  const token = 'test-only-verification-token';
  const url = new URL('http://127.0.0.1/webhooks/messenger');
  url.search = new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': '123456789' });
  assert.equal(verifyMessengerChallenge(url, token), '123456789');
  assert.equal(verifyMessengerChallenge(url, 'wrong'), null);
  assert.equal(verifyMessengerChallenge(url, ''), null);
  assert.equal(verifyMessengerChallenge(url.toString(), token), null);
  for (const [key, value] of [['hub.mode', 'unsubscribe'], ['hub.challenge', ''], ['hub.challenge', 'x'.repeat(201)], ['hub.challenge', '\r\nInjected']]) {
    const invalid = new URL(url);
    invalid.searchParams.set(key, value);
    assert.equal(verifyMessengerChallenge(invalid, token), null);
  }
  const duplicate = new URL(url);
  duplicate.searchParams.append('hub.verify_token', token);
  assert.equal(verifyMessengerChallenge(duplicate, token), null);
});

test('parser returns only supported customer text and preserves exact text', () => {
  const raw = payload([
    makeEvent(),
    makeEvent({ sender: { id: pageId }, recipient: { id: senderId }, message: { mid: 'm_echo', text: 'echo', is_echo: true } }),
    { delivery: { mids: ['m_delivery'] } },
    { read: { watermark: 1796817600000 } },
    makeEvent({ message: { mid: 'm_image', attachments: [{ type: 'image' }] } }),
  ]);
  assert.deepEqual(parseMessengerEvents(raw, { pageId }), [{
    provider_event_id: 'm_test_001', sender_id: senderId, page_id: pageId,
    text: 'কালো টি-শার্টের দাম কত?', timestamp: 1796817600000,
  }]);
});

test('parser fails closed on an unowned entry, wrong recipient or malformed event', () => {
  const cases = [
    Buffer.from('{not json'),
    Buffer.from(JSON.stringify({ object: 'instagram', entry: [] })),
    Buffer.from(JSON.stringify({ object: 'page', entry: [{ id: '999', messaging: [makeEvent()] }] })),
    payload([makeEvent(), makeEvent({ recipient: { id: '999' } })]),
    payload([makeEvent({ sender: { id: '123\n456' } })]),
    payload([makeEvent({ sender: { id: pageId } })]),
    payload([makeEvent({ timestamp: '1796817600000' })]),
    payload([makeEvent({ message: { mid: 'contains space', text: 'hi' } })]),
    payload([makeEvent({ message: { mid: 'm_1', text: 'hi', is_echo: 'true' } })]),
    payload([makeEvent({ message: null })]),
    payload([makeEvent({ message: { mid: 'm_1', text: 'x'.repeat(2001) } })]),
    payload([makeEvent({ message: { mid: 'm_1', text: '  ' } })]),
    payload([makeEvent({ message: { mid: 'm_1', text: 'text\u0000' } })]),
    payload(Array.from({ length: 51 }, (_, i) => makeEvent({ message: { mid: `m_${i}`, text: 'hello' } }))),
    Buffer.alloc(256 * 1024 + 1),
  ];
  for (const raw of cases) {
    assert.throws(() => parseMessengerEvents(raw, { pageId }), { message: 'Invalid Messenger event' });
  }
  assert.throws(() => parseMessengerEvents(payload([makeEvent()]), { pageId: '../unsafe' }), { message: 'Invalid Messenger event' });
});

test('outbound helper makes one fixed-origin RESPONSE request with token only in header', async () => {
  let calls = 0;
  const result = await sendMessengerReply({
    pageId, pageToken: 'test-only-page-token', graphVersion: 'v27.0', recipientId: senderId,
    text: 'Your order request is awaiting seller approval.',
    fetchImpl: async (url, options) => {
      calls += 1;
      assert.equal(url, `https://graph.facebook.com/v27.0/${pageId}/messages`);
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.Authorization, 'Bearer test-only-page-token');
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.signal instanceof AbortSignal, true);
      assert.deepEqual(JSON.parse(options.body), {
        recipient: { id: senderId }, messaging_type: 'RESPONSE',
        message: { text: 'Your order request is awaiting seller approval.' },
      });
      return new Response(JSON.stringify({ recipient_id: senderId, message_id: 'm_reply_001' }));
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { message_id: 'm_reply_001', recipient_id: senderId });
});

test('outbound helper rejects invalid configuration without contacting any service', async () => {
  const base = { pageId, pageToken: 'test-only-page-token', graphVersion: 'v27.0', recipientId: senderId, text: 'Hello' };
  const invalid = [
    { graphVersion: undefined }, { graphVersion: 'latest' }, { graphVersion: 'v27.0/../../evil' },
    { pageId: '../another-page' }, { recipientId: 'bad\nrecipient' },
    { pageToken: 'token\r\nInjected: yes' }, { text: 'x'.repeat(2001) },
  ];
  for (const overrides of invalid) {
    let called = false;
    await assert.rejects(sendMessengerReply({ ...base, ...overrides, fetchImpl: async () => { called = true; } }), { message: 'Messenger reply failed' });
    assert.equal(called, false);
  }
});

test('outbound helper does not retry ambiguous failures or expose provider details', async () => {
  const base = { pageId, pageToken: 'secret-page-token', graphVersion: 'v27.0', recipientId: senderId, text: 'Hello' };
  for (const response of [
    () => { throw new Error('network failure exposing secret-page-token'); },
    () => new Response(JSON.stringify({ error: { message: 'secret-page-token rejected' } }), { status: 401 }),
    () => new Response('{bad JSON'),
    () => new Response(JSON.stringify({ recipient_id: '999', message_id: 'm_wrong' })),
    () => new Response(JSON.stringify({ recipient_id: senderId, message_id: 'm_ok', error: {} })),
  ]) {
    let calls = 0;
    await assert.rejects(sendMessengerReply({ ...base, fetchImpl: async () => { calls += 1; return response(); } }), { message: 'Messenger reply failed' });
    assert.equal(calls, 1);
  }
});
