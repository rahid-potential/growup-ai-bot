#!/usr/bin/env node
import { readFile } from 'node:fs/promises';

const help = `GrowUp AI seller controls (local prototype)

  npm run seller -- products
  npm run seller -- orders
  npm run seller -- confirm ORDER_ID
  npm run seller -- reject ORDER_ID
  npm run seller -- handoffs
  npm run seller -- inbox
  npm run seller -- outbox
  npm run seller -- messages CONVERSATION_ID
  npm run seller -- reply CONVERSATION_ID "I can help you with this order."
  npm run seller -- resume CONVERSATION_ID
  npm run seller -- upsert product.json

The reply command records a local seller reply. It does not send a Facebook message.
The inbox command includes Messenger events that need review after processing fails.
The outbox command displays replies queued by the dry-run Messenger adapter.
Resuming the bot clears that conversation's unfinished checkout.
`;

async function main() {
  const [command, id, ...words] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help') return console.log(help);
  let config;
  try {
    config = JSON.parse(await readFile(new URL('../.local-credentials.json', import.meta.url), 'utf8'));
  } catch {
    throw new Error('Run npm run setup first and start the server with npm run core.');
  }
  const base = new URL(config.base_url);
  if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) {
    throw new Error('This prototype client accepts only a local HTTP server.');
  }
  function needId() {
    if (!id) throw new Error(`The ${command} command requires an ID or filename. See --help.`);
    return encodeURIComponent(id);
  }
  let path, body;
  switch (command) {
    case 'products': path = '/api/products'; break;
    case 'orders': path = '/api/orders'; break;
    case 'handoffs': path = '/api/conversations'; break;
    case 'inbox': path = '/api/messenger/inbox'; break;
    case 'outbox': path = '/api/messenger/outbox'; break;
    case 'messages': path = `/api/conversations/${needId()}/messages`; break;
    case 'confirm':
    case 'reject': path = `/api/orders/${needId()}/${command}`; body = {}; break;
    case 'resume': path = `/api/conversations/${needId()}/resume`; body = {}; break;
    case 'reply':
      path = `/api/conversations/${needId()}/reply`;
      if (!words.length) throw new Error('Provide the seller reply text after the conversation ID.');
      body = { text: words.join(' ') };
      break;
    case 'upsert':
      needId();
      path = '/api/products';
      body = JSON.parse(await readFile(id, 'utf8'));
      break;
    default: throw new Error(`Unknown command: ${command}. See --help.`);
  }
  const response = await fetch(new URL(path, base), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${config.seller_token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  let result = await response.json();
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
  if (command === 'handoffs') result = { conversations: result.conversations.filter((c) => c.human || c.stage === 'human') };
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error(`Seller command failed: ${error.message}`);
  if (error.cause?.code === 'ECONNREFUSED') console.error('Start the server in another terminal: npm run core');
  process.exitCode = 1;
});
