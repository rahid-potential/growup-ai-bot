import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createStore } from '../src/store.mjs';
import { seedDemoShop } from '../src/demo.mjs';

process.umask(0o077);
if (existsSync('.env') || existsSync('.local-credentials.json') || existsSync('data/growup.sqlite')) {
  console.error('Setup already exists. It was left unchanged. Run npm run portal (or npm start), or use a fresh project folder.');
  process.exit(1);
}
mkdirSync('data', { recursive: true, mode: 0o700 });
const dataKey = randomBytes(32).toString('base64');
const store = createStore(resolve('data/growup.sqlite'), dataKey);
const { tenant, token } = seedDemoShop(store);
store.close();
writeFileSync('.env', [
  'HOST=127.0.0.1', 'PORT=3000', 'DB_PATH=./data/growup.sqlite', `DATA_KEY=${dataKey}`,
  'AI_ENABLED=false', 'ANTHROPIC_API_KEY=', 'ANTHROPIC_MODEL=claude-haiku-5-5',
  'MESSENGER_MODE=dry-run', `MESSENGER_TENANT_ID=${tenant.id}`, 'MESSENGER_APP_SECRET=',
  `MESSENGER_VERIFY_TOKEN=${randomBytes(32).toString('hex')}`, 'MESSENGER_PAGE_ID=',
  'MESSENGER_PAGE_TOKEN=', 'MESSENGER_GRAPH_VERSION=',
  'PAYMENT_BKASH_NUMBER=', 'PAYMENT_NAGAD_NUMBER=', '',
].join('\n'), { mode: 0o600, flag: 'wx' });
writeFileSync('.local-credentials.json', JSON.stringify({ base_url: 'http://127.0.0.1:3000',
  seller_token: token, tenant_id: tenant.id, shop_name: tenant.name }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
console.log('Demo shop and sample products created. No external accounts connected.\nRun npm run portal and open http://127.0.0.1:3100 (or npm start, then npm run chat).\nKeep .env and .local-credentials.json private; back up the database and encryption key separately.');
