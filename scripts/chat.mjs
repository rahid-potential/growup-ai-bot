#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

async function main() {
  let config;
  try {
    config = JSON.parse(await readFile(new URL('../.local-credentials.json', import.meta.url), 'utf8'));
  } catch {
    throw new Error('Run npm run setup first, then start the server with npm run core in another terminal.');
  }
  const base = new URL(config.base_url);
  if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) {
    throw new Error('This prototype client accepts only a local HTTP server.');
  }
  async function call(path, token, body) {
    const response = await fetch(new URL(path, base), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
    return result;
  }
  const session = await call('/api/conversations', config.seller_token, { language: 'en' });
  console.log(`\nGrowUp AI — ${config.shop_name || 'demo shop'}\n`);
  console.log('Local customer conversation. No message is sent to Facebook.');
  console.log('Try: black t shirt price  |  /catalog  |  /buy TSHIRT-BLK-M 1');
  console.log('Commands: /orders, /human, /lang bn, /cancel, /inbox, /exit');
  console.log(`Conversation: ${session.conversation_id}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'You > ' });
  let paused = false;
  let closed = false;
  let polling = false;
  let pending = Promise.resolve();
  const seenSellerMessages = new Set();

  async function checkInbox(showEmpty = false) {
    if (polling || closed) return;
    polling = true;
    try {
      const result = await call('/api/messages', session.token);
      let count = 0;
      for (const message of result.messages) {
        if (!['seller', 'merchant', 'human'].includes(message.role)) continue;
        const key = `${message.created_at}\n${message.role}\n${message.text}`;
        if (seenSellerMessages.has(key)) continue;
        seenSellerMessages.add(key);
        console.log(`\nSeller > ${message.text}`);
        count += 1;
      }
      if (showEmpty && count === 0) console.log('No new seller replies.');
      if (count) rl.prompt(true);
    } finally {
      polling = false;
    }
  }

  const timer = setInterval(() => {
    if (paused) checkInbox().catch(() => {});
  }, 3000);
  timer.unref();
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return rl.prompt();
    if (text === '/exit') return rl.close();
    pending = pending.then(async () => {
      if (text === '/inbox') {
        await checkInbox(true);
      } else {
        const result = await call('/api/chat', session.token, { message_id: randomUUID(), text });
        if (result.reply) console.log(`\nBot > ${result.reply}\n`);
        paused = result.handoff;
        if (paused && result.reply === null) console.log('Message recorded for the seller; automatic replies are paused.');
        if (result.order_id) console.log(`Order request: ${result.order_id}`);
      }
    }).catch((error) => {
      console.error(`Error: ${error.message}`);
      if (error.cause?.code === 'ECONNREFUSED') console.error('Start the server in another terminal: npm run core');
    }).finally(() => { if (!closed) rl.prompt(); });
  });
  rl.on('close', () => { closed = true; clearInterval(timer); console.log('\nChat closed.'); });
  rl.prompt();
}

main().catch((error) => {
  console.error(`Chat could not start: ${error.message}`);
  if (error.cause?.code === 'ECONNREFUSED') console.error('Start the server in another terminal: npm run core');
  process.exitCode = 1;
});
