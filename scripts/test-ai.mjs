// Checks AI provider keys from this computer, with the same requests the live bot sends, and prints
// each provider's own answer or error. Keys are read from .env and never printed.
// Run: npm run test:ai
//   GROQ_API_KEY=...       GROQ_MODEL=...      (model name from console.groq.com/docs/models)
//   GEMINI_API_KEY=...     GEMINI_MODEL=...    (e.g. a "flash" model from aistudio.google.com)
//   OPENAI_API_KEY=...     OPENAI_MODEL=...
//   ANTHROPIC_API_KEY=...  ANTHROPIC_MODEL=... (optional; claude-haiku-5-5 if empty)
import { callModel } from '../src/ai-providers.mjs';
import { runModerator, TOOLS } from '../src/agent.mjs';

const env = name => String(process.env[name] || '').trim();
const chosen = [
  ['groq', env('GROQ_API_KEY'), env('GROQ_MODEL')],
  ['gemini', env('GEMINI_API_KEY'), env('GEMINI_MODEL')],
  ['openai', env('OPENAI_API_KEY'), env('OPENAI_MODEL')],
  ['anthropic', env('ANTHROPIC_API_KEY'), env('ANTHROPIC_MODEL') || 'claude-haiku-5-5'],
].filter(([, key]) => key);
if (!chosen.length) {
  console.error('Add a key to .env first, for example GROQ_API_KEY and GROQ_MODEL. Do not paste keys into chat.');
  process.exit(1);
}

const products = [
  { sku: 'TSHIRT-BLK-M', name: 'Cotton T-shirt', variant: 'Black / M', price_minor: 65000, stock: 10, available: true, keywords: ['kalo', 'black'] },
  { sku: 'TSHIRT-BLK-L', name: 'Cotton T-shirt', variant: 'Black / L', price_minor: 65000, stock: 5, available: true, keywords: ['kalo', 'black'] },
];
const tenant = { id: 'test-shop', name: 'Demo Clothing', delivery_fee_minor: 6000 };
const state = { stage: 'browse' };
let failed = false;

for (const [provider, apiKey, model] of chosen) {
  console.log(`\n=== ${provider} (model: ${model || 'not set'}) ===`);
  const target = { provider, apiKey, model };
  // 1. The same two-step check as the admin "Check key" button.
  const system = 'This is a connection check for a shop assistant. Use search_products to look for the product, then answer in one short sentence.';
  const transcript = [{ role: 'user', text: 'Do you have a black t-shirt?' }];
  let step = 'first request';
  try {
    const first = await callModel(target, { system, transcript, tools: TOOLS });
    console.log(`1st request: OK (${first.toolCalls.length ? `tool call: ${first.toolCalls.map(c => c.name).join(', ')}` : `text: ${first.text.slice(0, 120)}`})`);
    if (first.toolCalls.length) {
      step = 'tool result request';
      transcript.push({ role: 'assistant', text: first.text, toolCalls: first.toolCalls },
        { role: 'tool', results: first.toolCalls.map(c => ({ id: c.id, name: c.name, content: JSON.stringify({ matches: [{ sku: 'TEST-1', name: 'Cotton T-shirt', variant: 'Black / M', price_taka: 650, available: true }] }) })) });
      const second = await callModel(target, { system, transcript, tools: TOOLS });
      console.log(`2nd request: OK (${second.text ? `text: ${second.text.slice(0, 160)}` : 'another tool call'})`);
    }
  } catch (error) {
    failed = true;
    console.log(`FAILED at the ${step}: ${error.message}`);
    continue;
  }
  // 2. A real moderator turn with a small pretend shop.
  const reasons = [];
  const result = await runModerator({ text: 'kalo tshirt ache? dam koto?', state, products, tenant, providers: [target], log: r => reasons.push(r) });
  if (result) console.log(`Moderator reply: ${result.reply.replace(/\s+/g, ' ').slice(0, 300)}`);
  else { failed = true; console.log(`Moderator: no reply (${reasons.join('; ') || 'no reason given'})`); }
}
process.exit(failed ? 1 : 0);
