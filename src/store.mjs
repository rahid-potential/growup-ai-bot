import { randomUUID } from 'node:crypto';
import { openDatabase } from './db.mjs';
import { AppError, createVault, cleanText, hash, newToken, objectKeys, validProduct } from './security.mjs';
import { DAY_MS, DHAKA_OFFSET_MS, PLAN_DAYS, PLANS, dhakaDate, usageMonth } from './plans.mjs';
import { DEFAULT_RULES } from './engine.mjs';
import { PROVIDERS, normalizeModel, validModel } from './ai-providers.mjs';
import { MAX_OFFERS, OFFER_KINDS, normalizeCode, quote, validCode } from './offers.mjs';

const TABLES = ['metadata', 'tenants', 'products', 'conversations', 'messages', 'events', 'orders', 'audit',
  'messenger_links', 'inbox', 'outbox', 'subscriptions', 'payments', 'product_images', 'portal_accounts', 'portal_sessions',
  'portal_simulator', 'bot_replies', 'bot_rules', 'payment_methods', 'password_resets',
  'messenger_pages', 'messenger_connects', 'ai_providers', 'bot_settings', 'plans', 'plan_versions', 'inquiries', 'offers'];

// Bump when SCHEMA_SQL/LOCKDOWN_SQL change; a database already at this version skips setup (fast cold starts).
const SCHEMA_VERSION = '12';

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS tenants (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    delivery_fee_minor INTEGER NOT NULL CHECK(delivery_fee_minor >= 0)
  );
  CREATE TABLE IF NOT EXISTS products (
    tenant_id TEXT NOT NULL REFERENCES tenants(id), sku TEXT NOT NULL, name TEXT NOT NULL,
    variant TEXT NOT NULL, price_minor INTEGER NOT NULL CHECK(price_minor > 0),
    stock INTEGER NOT NULL CHECK(stock >= 0), keywords TEXT NOT NULL,
    PRIMARY KEY(tenant_id, sku)
  );
  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), token_hash TEXT UNIQUE,
    expires_at BIGINT NOT NULL, state_enc TEXT NOT NULL, stage TEXT NOT NULL,
    created_at TEXT NOT NULL, UNIQUE(tenant_id,id)
  );
  CREATE TABLE IF NOT EXISTS messages (
    seq BIGSERIAL PRIMARY KEY, id TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
    role TEXT NOT NULL, text_enc TEXT NOT NULL, created_at TEXT NOT NULL,
    FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id)
  );
  CREATE TABLE IF NOT EXISTS events (
    tenant_id TEXT NOT NULL, conversation_id TEXT NOT NULL, event_id TEXT NOT NULL,
    body_hash TEXT NOT NULL, response_enc TEXT NOT NULL,
    PRIMARY KEY(tenant_id,conversation_id,event_id),
    FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id)
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
    sku TEXT NOT NULL, product_name TEXT NOT NULL, product_variant TEXT NOT NULL,
    quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 20),
    unit_price_minor INTEGER NOT NULL, delivery_fee_minor INTEGER NOT NULL,
    total_minor BIGINT NOT NULL, customer_enc TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending_seller_confirmation','confirmed','rejected')),
    created_at TEXT NOT NULL,
    FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id),
    FOREIGN KEY(tenant_id,sku) REFERENCES products(tenant_id,sku)
  );
  CREATE TABLE IF NOT EXISTS audit (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
    action TEXT NOT NULL, subject TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messenger_links (
    tenant_id TEXT NOT NULL, page_id TEXT NOT NULL, sender_hash TEXT NOT NULL,
    sender_enc TEXT NOT NULL, conversation_id TEXT NOT NULL, last_inbound BIGINT NOT NULL,
    PRIMARY KEY(tenant_id,page_id,sender_hash),
    FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id)
  );
  CREATE TABLE IF NOT EXISTS inbox (
    seq BIGSERIAL, id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
    provider_event_id TEXT NOT NULL, event_enc TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
    UNIQUE(tenant_id,provider_event_id)
  );
  CREATE TABLE IF NOT EXISTS outbox (
    seq BIGSERIAL, id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
    inbox_id TEXT UNIQUE REFERENCES inbox(id), payload_enc TEXT NOT NULL,
    status TEXT NOT NULL, created_at TEXT NOT NULL,
    FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id)
  );
  CREATE TABLE IF NOT EXISTS subscriptions (
    tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
    plan TEXT NOT NULL, expires_at BIGINT,
    status TEXT NOT NULL CHECK(status IN ('active','suspended')), suspended_reason TEXT,
    ai_month TEXT NOT NULL, ai_used INTEGER NOT NULL CHECK(ai_used >= 0), updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
    plan TEXT NOT NULL, amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
    method TEXT NOT NULL, trx_id TEXT NOT NULL, sender_enc TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')), reason TEXT,
    created_at TEXT NOT NULL, decided_at TEXT, UNIQUE(method,trx_id)
  );
  CREATE INDEX IF NOT EXISTS payments_status ON payments(status,created_at);
  CREATE UNIQUE INDEX IF NOT EXISTS payments_one_pending ON payments(tenant_id) WHERE status='pending';
  CREATE TABLE IF NOT EXISTS product_images (
    tenant_id TEXT NOT NULL, sku TEXT NOT NULL, mime TEXT NOT NULL CHECK(mime IN ('image/png','image/jpeg','image/webp')),
    data BYTEA NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(tenant_id,sku),
    FOREIGN KEY(tenant_id,sku) REFERENCES products(tenant_id,sku)
  );
  CREATE TABLE IF NOT EXISTS portal_accounts (
    email TEXT PRIMARY KEY, name TEXT NOT NULL, tenant TEXT NOT NULL DEFAULT '', credential TEXT NOT NULL DEFAULT '',
    salt TEXT NOT NULL, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('seller','admin'))
  );
  CREATE TABLE IF NOT EXISTS portal_sessions (
    id TEXT PRIMARY KEY, email TEXT NOT NULL REFERENCES portal_accounts(email) ON DELETE CASCADE, expires BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS portal_simulator (
    sid TEXT PRIMARY KEY REFERENCES portal_sessions(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL, token_enc TEXT NOT NULL, created BIGINT NOT NULL
  );
  -- v3: seller-controlled availability, product removal, editable bot replies and keyword rules.
  ALTER TABLE products ADD COLUMN IF NOT EXISTS available BOOLEAN NOT NULL DEFAULT TRUE;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS deleted BOOLEAN NOT NULL DEFAULT FALSE;
  CREATE TABLE IF NOT EXISTS bot_replies (
    tenant_id TEXT NOT NULL REFERENCES tenants(id), key TEXT NOT NULL, language TEXT NOT NULL CHECK(language IN ('en','bn')),
    text TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(tenant_id,key,language)
  );
  CREATE TABLE IF NOT EXISTS bot_rules (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), keywords TEXT NOT NULL,
    reply TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_rules_tenant ON bot_rules(tenant_id,created_at);
  -- v5: payment methods the admin manages (mobile banking or bank account), and email password-reset codes.
  CREATE TABLE IF NOT EXISTS payment_methods (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('mobile','bank')), name TEXT NOT NULL,
    account_number TEXT NOT NULL, account_name TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '',
    district TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TEXT NOT NULL
  );
  ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_method_check;
  ALTER TABLE payments ADD COLUMN IF NOT EXISTS method_id TEXT;
  CREATE TABLE IF NOT EXISTS password_resets (
    email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, code_expires BIGINT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    token_hash TEXT, token_expires BIGINT, sent_at BIGINT NOT NULL
  );
  -- One Facebook Page per seller, and a Page belongs to one seller. The Page token is encrypted.
  CREATE TABLE IF NOT EXISTS messenger_pages (
    page_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL UNIQUE REFERENCES tenants(id),
    page_name TEXT NOT NULL, token_enc TEXT NOT NULL, connected_at TEXT NOT NULL
  );
  -- AI providers chosen by the admin; API keys are encrypted.
  CREATE TABLE IF NOT EXISTS ai_providers (
    provider TEXT PRIMARY KEY, key_enc TEXT,
    model TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 1, enabled BOOLEAN NOT NULL DEFAULT FALSE, updated_at TEXT NOT NULL
  );
  -- Per-shop bot settings: the AI moderator switch and the seller's notes for it.
  CREATE TABLE IF NOT EXISTS bot_settings (
    tenant_id TEXT PRIMARY KEY REFERENCES tenants(id), ai_moderator BOOLEAN NOT NULL DEFAULT TRUE,
    instructions TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
  );
  -- A Facebook login in progress: state and browser nonce (hashed), then the Pages to choose from (encrypted).
  CREATE TABLE IF NOT EXISTS messenger_connects (
    tenant_id TEXT PRIMARY KEY REFERENCES tenants(id), state_hash TEXT NOT NULL UNIQUE, nonce_hash TEXT NOT NULL,
    expires BIGINT NOT NULL, pages_enc TEXT
  );
  -- v8: plans the admin manages. Each change is a new version with the date it starts from,
  -- so past payments keep their price and a change can be scheduled ahead.
  CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY, position INTEGER NOT NULL DEFAULT 1, archived BOOLEAN NOT NULL DEFAULT FALSE,
    featured BOOLEAN NOT NULL DEFAULT FALSE, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS plan_versions (
    id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES plans(id), name TEXT NOT NULL,
    price_minor INTEGER NOT NULL CHECK(price_minor >= 0), days INTEGER NOT NULL CHECK(days BETWEEN 1 AND 366),
    ai_replies INTEGER NOT NULL CHECK(ai_replies >= 0), features TEXT NOT NULL, effective_from BIGINT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS plan_versions_plan ON plan_versions(plan_id,effective_from);
  ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_plan_check;
  ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_plan_check;
  ALTER TABLE payments ADD COLUMN IF NOT EXISTS days INTEGER;
  -- v9: the provider list is checked in code (Groq added), not by a fixed database list.
  ALTER TABLE ai_providers DROP CONSTRAINT IF EXISTS ai_providers_provider_check;
  -- v10: messages from the website contact form; the admin replies by email. Personal details are encrypted.
  CREATE TABLE IF NOT EXISTS inquiries (
    id TEXT PRIMARY KEY, name_enc TEXT NOT NULL, email_enc TEXT NOT NULL, message_enc TEXT NOT NULL, replies_enc TEXT,
    status TEXT NOT NULL CHECK(status IN ('new','replied','closed')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS inquiries_status ON inquiries(status,created_at);
  CREATE TABLE IF NOT EXISTS offers (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id), name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('percent','amount','free_delivery')), value INTEGER NOT NULL CHECK(value >= 0),
    skus TEXT NOT NULL, min_order_minor BIGINT NOT NULL DEFAULT 0 CHECK(min_order_minor >= 0), code TEXT,
    starts_at BIGINT NOT NULL, ends_at BIGINT NOT NULL, active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id, code)
  );
  CREATE INDEX IF NOT EXISTS offers_tenant ON offers(tenant_id, ends_at);
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS offer_name TEXT NOT NULL DEFAULT '';
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_minor BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE bot_settings ADD COLUMN IF NOT EXISTS bot_enabled BOOLEAN NOT NULL DEFAULT TRUE;
  CREATE INDEX IF NOT EXISTS messages_conversation ON messages(tenant_id,conversation_id,seq);
  CREATE INDEX IF NOT EXISTS orders_tenant ON orders(tenant_id,created_at);
  CREATE INDEX IF NOT EXISTS conversations_tenant ON conversations(tenant_id,created_at);
`;

// Supabase exposes the "public" schema over its REST API. These tables live in a private schema,
// and row-level security (with no policies) blocks Supabase's anon/authenticated roles as well.
const LOCKDOWN_SQL = `
  ${TABLES.map(t => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`).join('\n  ')}
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
      EXECUTE 'REVOKE ALL ON SCHEMA growup FROM anon, authenticated';
      EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA growup FROM anon, authenticated';
    END IF;
  END $$;
`;

const isUniqueViolation = error => error?.code === '23505';
/** An ordinary email address (no spaces, quotes or angle brackets, so it is safe in mail headers). */
export const validEmail = email => typeof email === 'string' && email.length <= 254 &&
  /^[^\s@<>"'(),;:\\[\]]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/.test(email);

/** Adds the starter keyword replies to a shop; the first is listed first (newest). */
async function seedDefaultRules(db, tenantId) {
  const base = Date.now();
  for (const [i, rule] of DEFAULT_RULES.entries()) {
    await db.run('INSERT INTO bot_rules(id,tenant_id,keywords,reply,created_at) VALUES(?,?,?,?,?)',
      [randomUUID(), tenantId, JSON.stringify(rule.keywords), rule.reply, new Date(base - i).toISOString()]);
  }
}

/**
 * Opens the database, creates/updates the schema and returns the async data API.
 * @param {{url?: string, dataDir?: string, caCert?: string}} database
 */
export async function createStore(database = {}, dataKey) {
  const vault = createVault(dataKey);
  const db = await openDatabase(database);
  try {
    const schemaVersion = async () => {
      const exists = await db.one(`SELECT to_regclass('${db.schema}.metadata') AS t`);
      return exists?.t ? (await db.one("SELECT value FROM metadata WHERE key='schema_version'"))?.value : null;
    };
    if (await schemaVersion() !== SCHEMA_VERSION) {
      await db.exec(`CREATE SCHEMA IF NOT EXISTS ${db.schema};`);
      await db.transaction(async () => {
        await db.lock('growup-schema');
        await db.exec(SCHEMA_SQL);
        await db.exec(LOCKDOWN_SQL);
        // v8: a database without plans gets the starting Free, Basic and Pro plans once.
        if (!await db.one('SELECT 1 AS x FROM plans LIMIT 1')) {
          const created = new Date().toISOString();
          for (const [i, plan] of Object.values(PLANS).entries()) {
            await db.run('INSERT INTO plans(id,position,archived,featured,created_at) VALUES(?,?,FALSE,?,?)', [plan.id, i + 1, plan.id === 'basic', created]);
            await db.run(`INSERT INTO plan_versions(id,plan_id,name,price_minor,days,ai_replies,features,effective_from,created_at)
              VALUES(?,?,?,?,?,?,?,0,?)`, [randomUUID(), plan.id, plan.name, plan.price_minor, PLAN_DAYS, plan.ai_replies, JSON.stringify(plan.features), created]);
          }
        }
        // v4: shops created before starter keyword replies existed get them once.
        if (await schemaVersion() === '3') {
          for (const { id } of await db.all('SELECT id FROM tenants t WHERE NOT EXISTS (SELECT 1 FROM bot_rules r WHERE r.tenant_id=t.id)')) {
            await seedDefaultRules(db, id);
          }
        }
        await db.run(`INSERT INTO metadata(key,value) VALUES('schema_version',?)
          ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [SCHEMA_VERSION]);
      });
    }
    const existingKeyCheck = await db.one('SELECT value FROM metadata WHERE key=?', ['key_check']);
    if (existingKeyCheck) {
      let ok = false;
      try { ok = vault.open(existingKeyCheck.value, 'database-key-check') === 'growup-v1'; } catch { ok = false; }
      if (!ok) throw new Error('DATA_KEY does not match this database. Restore the original key.');
    } else {
      await db.run('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT (key) DO NOTHING', ['key_check', vault.seal('growup-v1', 'database-key-check')]);
    }
    // An interrupted external send has an uncertain outcome and is never automatically retried.
    await db.run("UPDATE outbox SET status='needs_review' WHERE status='sending'");
  } catch (error) {
    await db.close().catch(() => {});
    throw error;
  }

  const at = () => new Date().toISOString();
  let aiCache = null;
  // Plans and all their versions, cached for 30 seconds; which version applies is worked out at each call.
  let planCache = null;
  const loadPlans = async ({ fresh = false } = {}) => {
    if (!fresh && planCache && planCache.until > Date.now()) return planCache.plans;
    const rows = await db.all('SELECT id,position,archived,featured,created_at FROM plans ORDER BY position, created_at, id');
    const versions = await db.all(`SELECT id,plan_id,name,price_minor,days,ai_replies,features,effective_from,created_at
      FROM plan_versions ORDER BY effective_from, created_at`);
    const plans = rows.map(p => ({ id: p.id, position: p.position, archived: Boolean(p.archived), featured: Boolean(p.featured),
      versions: versions.filter(v => v.plan_id === p.id).map(v => ({ id: v.id, name: v.name, price_minor: v.price_minor, days: v.days,
        ai_replies: v.ai_replies, features: JSON.parse(v.features), effective_from: Number(v.effective_from), created_at: v.created_at })) }));
    planCache = { plans, until: Date.now() + 30000 };
    return plans;
  };
  const versionAt = (plan, now = Date.now()) => plan?.versions.filter(v => v.effective_from <= now).at(-1) ?? null;
  const versionView = v => v && ({ id: v.id, name: v.name, price_minor: v.price_minor, days: v.days, ai_replies: v.ai_replies,
    features: [...v.features], effective_from: v.effective_from });
  /** What a seller or visitor sees: the version in force now, and the next scheduled change if any. */
  const planView = (plan, now = Date.now()) => {
    const current = versionAt(plan, now);
    if (!current) return null;
    const next = plan.versions.find(v => v.effective_from > now);
    const { id: version_id, ...shown } = versionView(current);
    return { id: plan.id, version_id, ...shown, featured: plan.featured, next_change: next ? versionView(next) : null };
  };
  /** "YYYY-MM-DD" (midnight in Dhaka) or empty for now. Today means now; past days and more than a year ahead are refused. */
  const startTime = value => {
    const now = Date.now();
    if (value === undefined || value === null || value === '') return now;
    const day = String(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day + 'T00:00:00Z')) || new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) !== day) {
      throw new AppError(400, 'Invalid start date');
    }
    if (day < dhakaDate(now)) throw new AppError(400, 'The start date cannot be in the past');
    const at0 = Date.parse(day + 'T00:00:00Z') - DHAKA_OFFSET_MS;
    if (at0 > now + 366 * DAY_MS) throw new AppError(400, 'The start date must be within a year');
    return Math.max(at0, now);
  };
  const planFields = (input, free) => {
    const name = cleanText(String(input.name ?? ''), 'plan name', 2, 40);
    const price = input.price_minor;
    if (free) {
      if (price !== undefined && price !== 0) throw new AppError(400, 'The Free plan must stay free');
    } else if (!Number.isSafeInteger(price) || price < 100 || price > 100000000) throw new AppError(400, 'Price must be between ৳1 and ৳1,000,000');
    const days = free ? PLAN_DAYS : input.days;
    if (!Number.isSafeInteger(days) || days < 1 || days > 366) throw new AppError(400, 'Days must be 1–366');
    if (!Number.isSafeInteger(input.ai_replies) || input.ai_replies < 0 || input.ai_replies > 1000000) throw new AppError(400, 'AI replies must be 0–1,000,000');
    if (!Array.isArray(input.features) || input.features.length > 8) throw new AppError(400, 'Add at most 8 features');
    const features = input.features.map(f => cleanText(String(f ?? ''), 'feature', 1, 80));
    return { name, price_minor: free ? 0 : price, days, ai_replies: input.ai_replies, features };
  };
  const insertVersion = async (planId, fields, effectiveFrom) => {
    const id = randomUUID();
    await db.run(`INSERT INTO plan_versions(id,plan_id,name,price_minor,days,ai_replies,features,effective_from,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`, [id, planId, fields.name, fields.price_minor, fields.days, fields.ai_replies, JSON.stringify(fields.features), effectiveFrom, at()]);
    return id;
  };
  const product = row => {
    if (!row) return null;
    const { image_version, ...rest } = row;
    return { ...rest, available: rest.available !== false, keywords: JSON.parse(row.keywords),
      has_image: Boolean(image_version), image_version: image_version || null };
  };
  const PRODUCT_COLUMNS = `p.sku,p.name,p.variant,p.price_minor,p.stock,p.keywords,p.available,
    (SELECT updated_at FROM product_images i WHERE i.tenant_id=p.tenant_id AND i.sku=p.sku) AS image_version`;
  const order = row => {
    if (!row) return null;
    const { customer_enc, ...rest } = row;
    return { ...rest, customer: vault.open(customer_enc, `order:${row.tenant_id}:${row.id}`) };
  };

  const api = {
    /** Low-level query helpers (used by the portal for its accounts and sessions). */
    db,
    vault,
    transaction: fn => db.transaction(fn),
    async audit(tenantId, action, subject) {
      await db.run('INSERT INTO audit(id,tenant_id,action,subject,created_at) VALUES(?,?,?,?,?)', [randomUUID(), tenantId, action, subject, at()]);
    },
    async createTenant({ name, delivery_fee_minor = 6000 }) {
      cleanText(name, 'shop name', 1, 100);
      if (!Number.isSafeInteger(delivery_fee_minor) || delivery_fee_minor < 0 || delivery_fee_minor > 1000000) throw new AppError(400, 'Invalid delivery fee');
      const id = randomUUID(), token = newToken('s');
      await db.transaction(async () => {
        await db.run('INSERT INTO tenants(id,name,token_hash,delivery_fee_minor) VALUES(?,?,?,?)', [id, name, hash(token), delivery_fee_minor]);
        await seedDefaultRules(db, id);
      });
      return { tenant: { id, name, delivery_fee_minor }, token };
    },
    tenant: id => db.one('SELECT id,name,delivery_fee_minor FROM tenants WHERE id=?', [id]),
    authenticateSeller: token => db.one('SELECT id,name,delivery_fee_minor FROM tenants WHERE token_hash=?', [hash(token)]),
    async rotateSellerToken(tenantId) {
      const token = newToken('s');
      const changed = await db.run('UPDATE tenants SET token_hash=? WHERE id=?', [hash(token), tenantId]);
      if (!changed) throw new AppError(404, 'Seller not found');
      await api.audit(tenantId, 'seller_key_rotated', tenantId);
      return token;
    },
    async upsertProduct(tenantId, input) {
      const p = validProduct(input);
      await db.run(`INSERT INTO products(tenant_id,sku,name,variant,price_minor,stock,keywords) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(tenant_id,sku) DO UPDATE SET name=excluded.name,variant=excluded.variant,
        price_minor=excluded.price_minor,stock=excluded.stock,keywords=excluded.keywords,
        available=CASE WHEN products.deleted THEN TRUE ELSE products.available END, deleted=FALSE`,
      [tenantId, p.sku, p.name, p.variant, p.price_minor, p.stock, JSON.stringify(p.keywords)]);
      await api.audit(tenantId, 'product_saved', p.sku);
      return p;
    },
    async listProducts(tenantId) {
      return (await db.all(`SELECT ${PRODUCT_COLUMNS} FROM products p WHERE p.tenant_id=? AND NOT p.deleted ORDER BY p.sku LIMIT 200`, [tenantId])).map(product);
    },
    async getProduct(tenantId, sku) {
      return product(await db.one(`SELECT ${PRODUCT_COLUMNS} FROM products p WHERE p.tenant_id=? AND p.sku=? AND NOT p.deleted`, [tenantId, sku]));
    },
    /** Available products are offered by the bot; unavailable ones are listed as unavailable even with stock. */
    async setProductAvailability(tenantId, sku, available) {
      if (typeof available !== 'boolean') throw new AppError(400, 'available must be true or false');
      const changed = await db.run('UPDATE products SET available=? WHERE tenant_id=? AND sku=? AND NOT deleted', [available, tenantId, sku]);
      if (!changed) throw new AppError(404, 'Product not found');
      await api.audit(tenantId, available ? 'product_available' : 'product_unavailable', sku);
      return api.getProduct(tenantId, sku);
    },
    /**
     * Removes a product and its picture. Past orders keep a link to their product, so a product
     * that has orders is hidden from the seller and the bot instead of being erased.
     */
    async deleteProduct(tenantId, sku) {
      return db.transaction(async () => {
        if (!await api.getProduct(tenantId, sku)) throw new AppError(404, 'Product not found');
        await db.run('DELETE FROM product_images WHERE tenant_id=? AND sku=?', [tenantId, sku]);
        const used = await db.one('SELECT 1 AS used FROM orders WHERE tenant_id=? AND sku=? LIMIT 1', [tenantId, sku]);
        if (used) await db.run('UPDATE products SET deleted=TRUE, available=FALSE WHERE tenant_id=? AND sku=?', [tenantId, sku]);
        else await db.run('DELETE FROM products WHERE tenant_id=? AND sku=?', [tenantId, sku]);
        await api.audit(tenantId, 'product_deleted', sku);
        return { deleted: sku };
      });
    },
    async setProductImage(tenantId, sku, mime, bytes) {
      if (!await api.getProduct(tenantId, sku)) throw new AppError(404, 'Product not found');
      await db.run(`INSERT INTO product_images(tenant_id,sku,mime,data,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(tenant_id,sku) DO UPDATE SET mime=excluded.mime, data=excluded.data, updated_at=excluded.updated_at`,
      [tenantId, sku, mime, Buffer.from(bytes), at()]);
      await api.audit(tenantId, 'product_image_saved', sku);
      return api.getProduct(tenantId, sku);
    },
    async productImage(tenantId, sku) {
      const row = await db.one('SELECT mime,data,updated_at FROM product_images WHERE tenant_id=? AND sku=?', [tenantId, sku]);
      return row ? { mime: row.mime, data: Buffer.from(row.data), updated_at: row.updated_at } : null;
    },
    async deleteProductImage(tenantId, sku) {
      if (!await api.getProduct(tenantId, sku)) throw new AppError(404, 'Product not found');
      await db.run('DELETE FROM product_images WHERE tenant_id=? AND sku=?', [tenantId, sku]);
      await api.audit(tenantId, 'product_image_removed', sku);
      return api.getProduct(tenantId, sku);
    },
    async createConversation(tenantId, language = 'en') {
      if (!['en', 'bn'].includes(language)) throw new AppError(400, 'Invalid language');
      const id = randomUUID(), token = newToken('c');
      const state = { stage: 'browse', language };
      await db.run('INSERT INTO conversations(id,tenant_id,token_hash,expires_at,state_enc,stage,created_at) VALUES(?,?,?,?,?,?,?)',
        [id, tenantId, hash(token), Date.now() + 86400000, vault.seal(state, `state:${tenantId}:${id}`), 'browse', at()]);
      return { conversation_id: id, token };
    },
    authenticateConversation(token) {
      return db.one('SELECT id,tenant_id FROM conversations WHERE token_hash=? AND expires_at>?', [hash(token), Date.now()]);
    },
    async conversation(tenantId, id) {
      const row = await db.one('SELECT * FROM conversations WHERE tenant_id=? AND id=?', [tenantId, id]);
      if (!row) throw new AppError(404, 'Conversation not found');
      return { id: row.id, tenant_id: row.tenant_id, state: vault.open(row.state_enc, `state:${tenantId}:${id}`) };
    },
    async saveState(tenantId, id, state) {
      const count = await db.run('UPDATE conversations SET state_enc=?,stage=? WHERE tenant_id=? AND id=?',
        [vault.seal(state, `state:${tenantId}:${id}`), state.stage, tenantId, id]);
      if (!count) throw new AppError(404, 'Conversation not found');
    },
    async listConversations(tenantId) {
      return (await db.all('SELECT id,stage,created_at FROM conversations WHERE tenant_id=? ORDER BY created_at DESC LIMIT 200', [tenantId]))
        .map(c => ({ ...c, human: c.stage === 'human' }));
    },
    async revokeConversation(tenantId, id) {
      await api.conversation(tenantId, id);
      await db.run('UPDATE conversations SET token_hash=NULL WHERE tenant_id=? AND id=?', [tenantId, id]);
      await api.audit(tenantId, 'session_revoked', id);
    },
    async addMessage(tenantId, conversationId, role, text) {
      const id = randomUUID();
      await db.run('INSERT INTO messages(id,tenant_id,conversation_id,role,text_enc,created_at) VALUES(?,?,?,?,?,?)',
        [id, tenantId, conversationId, role, vault.seal(text, `message:${tenantId}:${id}`), at()]);
    },
    async messages(tenantId, conversationId) {
      await api.conversation(tenantId, conversationId);
      const rows = await db.all('SELECT id,role,text_enc,created_at FROM messages WHERE tenant_id=? AND conversation_id=? ORDER BY seq DESC LIMIT 200',
        [tenantId, conversationId]);
      return rows.reverse().map(m => ({ role: m.role, text: vault.open(m.text_enc, `message:${tenantId}:${m.id}`), created_at: m.created_at }));
    },
    async cachedEvent(tenantId, conversationId, eventId, bodyHash) {
      const event = await db.one('SELECT body_hash,response_enc FROM events WHERE tenant_id=? AND conversation_id=? AND event_id=?',
        [tenantId, conversationId, eventId]);
      if (!event) return null;
      if (event.body_hash !== bodyHash) throw new AppError(409, 'Message ID already used for different content');
      return vault.open(event.response_enc, `event:${tenantId}:${conversationId}:${eventId}`);
    },
    fingerprint(tenantId, conversationId, text) {
      return vault.fingerprint(text, `message:${tenantId}:${conversationId}`);
    },
    async saveEvent(tenantId, conversationId, eventId, bodyHash, response) {
      await db.run('INSERT INTO events(tenant_id,conversation_id,event_id,body_hash,response_enc) VALUES(?,?,?,?,?)',
        [tenantId, conversationId, eventId, bodyHash, vault.seal(response, `event:${tenantId}:${conversationId}:${eventId}`)]);
    },
    async createOrderRequest(tenantId, conversationId, action) {
      const p = await api.getProduct(tenantId, action.sku), tenant = await api.tenant(tenantId);
      const quantity = action.quantity;
      if (!p || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20 || !p.available || p.stock < quantity) throw new AppError(409, 'Product no longer available');
      if (p.price_minor !== action.unit_price_minor || tenant.delivery_fee_minor !== action.delivery_fee_minor) throw new AppError(409, 'Quote changed; review your order again');
      // The offer is worked out again from the seller's saved offers: the customer gets exactly what they were shown, or nothing is ordered.
      const q = quote({ offers: await api.listOffers(tenantId), sku: p.sku, unit_price_minor: p.price_minor, quantity,
        delivery_fee_minor: tenant.delivery_fee_minor, code: action.code });
      if (q.discount_minor !== (action.discount_minor ?? 0) || q.delivery_discount_minor !== (action.delivery_discount_minor ?? 0)) {
        throw new AppError(409, 'Quote changed; review your order again');
      }
      const customer = action.customer;
      cleanText(customer?.name, 'customer name', 2, 100);
      cleanText(customer?.address, 'delivery address', 8, 500);
      if (typeof customer?.phone !== 'string' || !/^(?:\+?88)?01[3-9]\d{8}$/.test(customer.phone)) throw new AppError(400, 'Invalid phone');
      const id = randomUUID();
      await db.run(`INSERT INTO orders(id,tenant_id,conversation_id,sku,product_name,product_variant,quantity,unit_price_minor,
        delivery_fee_minor,total_minor,customer_enc,status,created_at,offer_name,discount_minor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [id, tenantId, conversationId, p.sku, p.name, p.variant, quantity, p.price_minor, tenant.delivery_fee_minor, q.total_minor,
        vault.seal(customer, `order:${tenantId}:${id}`), 'pending_seller_confirmation', at(), q.offer_name,
        q.discount_minor + q.delivery_discount_minor]);
      await api.audit(tenantId, 'order_requested', id);
      return api.getOrder(tenantId, id);
    },
    async getOrder(tenantId, id, { forUpdate = false } = {}) {
      const result = order(await db.one(`SELECT * FROM orders WHERE tenant_id=? AND id=?${forUpdate ? ' FOR UPDATE' : ''}`, [tenantId, id]));
      if (!result) throw new AppError(404, 'Order not found');
      return result;
    },
    async listOrders(tenantId) {
      return (await db.all('SELECT * FROM orders WHERE tenant_id=? ORDER BY created_at DESC LIMIT 200', [tenantId])).map(order);
    },
    customerOrders(tenantId, conversationId) {
      return db.all('SELECT id,status,sku,quantity,total_minor FROM orders WHERE tenant_id=? AND conversation_id=? ORDER BY created_at DESC LIMIT 10',
        [tenantId, conversationId]);
    },
    decideOrder(tenantId, id, decision) {
      return db.transaction(async () => {
        const current = await api.getOrder(tenantId, id, { forUpdate: true });
        const target = decision === 'confirm' ? 'confirmed' : 'rejected';
        if (current.status === target) return current;
        if (current.status !== 'pending_seller_confirmation') throw new AppError(409, 'Order already decided');
        if (target === 'confirmed') {
          const changed = await db.run('UPDATE products SET stock=stock-? WHERE tenant_id=? AND sku=? AND stock>=?',
            [current.quantity, tenantId, current.sku, current.quantity]);
          if (!changed) throw new AppError(409, 'Insufficient stock; request is still pending');
        }
        await db.run('UPDATE orders SET status=? WHERE tenant_id=? AND id=?', [target, tenantId, id]);
        await api.audit(tenantId, `order_${target}`, id);
        return api.getOrder(tenantId, id);
      });
    },
    enqueueMessenger(tenantId, events) {
      return db.transaction(async () => {
        for (const event of events) {
          const id = randomUUID();
          await db.run(`INSERT INTO inbox(id,tenant_id,provider_event_id,event_enc,created_at) VALUES(?,?,?,?,?)
            ON CONFLICT (tenant_id,provider_event_id) DO NOTHING`,
          [id, tenantId, event.provider_event_id, vault.seal(event, `inbox:${tenantId}:${id}`), at()]);
        }
      });
    },
    async nextInbox(tenantId) {
      const row = await db.one("SELECT * FROM inbox WHERE tenant_id=? AND status='pending' ORDER BY seq LIMIT 1", [tenantId]);
      return row ? { ...row, event: vault.open(row.event_enc, `inbox:${tenantId}:${row.id}`) } : null;
    },
    async listInbox(tenantId) {
      return (await db.all('SELECT id,status,created_at,event_enc FROM inbox WHERE tenant_id=? ORDER BY seq DESC LIMIT 200', [tenantId]))
        .map(row => ({ id: row.id, status: row.status, created_at: row.created_at, event: vault.open(row.event_enc, `inbox:${tenantId}:${row.id}`) }));
    },
    async finishInbox(id, status = 'done') { await db.run('UPDATE inbox SET status=? WHERE id=?', [status, id]); },
    /** Must run inside a transaction. */
    async messengerConversation(tenantId, event) {
      const senderHash = hash(event.sender_id);
      await db.lock(`messenger:${tenantId}:${event.page_id}:${senderHash}`);
      const link = await db.one('SELECT * FROM messenger_links WHERE tenant_id=? AND page_id=? AND sender_hash=?', [tenantId, event.page_id, senderHash]);
      if (link && event.timestamp < link.last_inbound) {
        throw new AppError(409, 'Out-of-order message requires seller review');
      }
      if (link) {
        await db.run('UPDATE messenger_links SET last_inbound=GREATEST(last_inbound,?) WHERE tenant_id=? AND page_id=? AND sender_hash=?',
          [event.timestamp, tenantId, event.page_id, senderHash]);
        return link.conversation_id;
      }
      const c = await api.createConversation(tenantId);
      // No customer bearer token is exposed for a provider-authenticated conversation.
      await db.run('UPDATE conversations SET token_hash=NULL WHERE tenant_id=? AND id=?', [tenantId, c.conversation_id]);
      await db.run('INSERT INTO messenger_links(tenant_id,page_id,sender_hash,sender_enc,conversation_id,last_inbound) VALUES(?,?,?,?,?,?)',
        [tenantId, event.page_id, senderHash, vault.seal(event.sender_id, `sender:${tenantId}:${c.conversation_id}`), c.conversation_id, event.timestamp]);
      return c.conversation_id;
    },
    async addOutbox(tenantId, conversationId, inboxId, payload, status = 'preview') {
      const id = randomUUID();
      await db.run(`INSERT INTO outbox(id,tenant_id,conversation_id,inbox_id,payload_enc,status,created_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT DO NOTHING`, [id, tenantId, conversationId, inboxId, vault.seal(payload, `outbox:${tenantId}:${id}`), status, at()]);
    },
    async listOutbox(tenantId) {
      return (await db.all('SELECT * FROM outbox WHERE tenant_id=? ORDER BY seq DESC LIMIT 100', [tenantId]))
        .map(row => ({ id: row.id, conversation_id: row.conversation_id, inbox_id: row.inbox_id, status: row.status, created_at: row.created_at,
          ...vault.open(row.payload_enc, `outbox:${tenantId}:${row.id}`) }));
    },
    async nextOutbox(tenantId) {
      const row = await db.one("SELECT * FROM outbox WHERE tenant_id=? AND status='pending' ORDER BY seq LIMIT 1", [tenantId]);
      return row ? { ...row, payload: vault.open(row.payload_enc, `outbox:${tenantId}:${row.id}`) } : null;
    },
    async outboxStatus(id, status) { await db.run('UPDATE outbox SET status=? WHERE id=?', [status, id]); },

    // ---- Subscriptions, AI quota and manual (bKash/Nagad TrxID) payments ----
    async subscription(tenantId) {
      if (!await api.tenant(tenantId)) throw new AppError(404, 'Seller not found');
      await db.run(`INSERT INTO subscriptions(tenant_id,plan,expires_at,status,suspended_reason,ai_month,ai_used,updated_at)
        VALUES(?,'free',NULL,'active',NULL,?,0,?) ON CONFLICT (tenant_id) DO NOTHING`, [tenantId, usageMonth(), at()]);
      const row = await db.one('SELECT * FROM subscriptions WHERE tenant_id=?', [tenantId]);
      const plans = await loadPlans();
      const paidVersion = row.plan !== 'free' && Number(row.expires_at) > Date.now() ? versionAt(plans.find(p => p.id === row.plan)) : null;
      const paidActive = Boolean(paidVersion);
      const effective = paidActive ? row.plan : 'free';
      const version = paidVersion ?? versionAt(plans.find(p => p.id === 'free'));
      const used = row.ai_month === usageMonth() ? row.ai_used : 0;
      const limit = version?.ai_replies ?? 0;
      return { plan: row.plan, effective_plan: effective, plan_name: version?.name ?? 'Free', expires_at: paidActive ? row.expires_at : null,
        expired: row.plan !== 'free' && !paidActive, status: row.status, suspended_reason: row.suspended_reason,
        ai_month: usageMonth(), ai_used: used, ai_limit: limit, ai_remaining: Math.max(0, limit - used) };
    },
    async isSuspended(tenantId) {
      return Boolean(await db.one("SELECT 1 AS x FROM subscriptions WHERE tenant_id=? AND status='suspended'", [tenantId]));
    },
    /** Counts one Claude-written reply against this month's quota. Returns false when the quota is used up. */
    async recordAiReply(tenantId) {
      const current = await api.subscription(tenantId);
      const month = current.ai_month;
      // Atomic: two parallel replies cannot both take the last unit of quota.
      const changed = await db.run(`UPDATE subscriptions SET
          ai_used = CASE WHEN ai_month=? THEN ai_used+1 ELSE 1 END, ai_month=?, updated_at=?
        WHERE tenant_id=? AND (ai_month<>? OR ai_used<?)`, [month, month, at(), tenantId, month, current.ai_limit]);
      return changed > 0;
    },
    async requestPayment(tenantId, input) {
      if (!input || typeof input !== 'object') throw new AppError(400, 'Invalid payment request');
      const plan = String(input.plan ?? '');
      const chosenPlan = (await loadPlans({ fresh: true })).find(p => p.id === plan && !p.archived && p.id !== 'free');
      const now = Date.now();
      if (!chosenPlan || !versionAt(chosenPlan, now)) throw new AppError(400, 'Choose a paid plan');
      // The seller pays the price they were shown. Right after a price change the price that was in
      // force during the last 24 hours is still accepted, so a payment sent just before the change counts.
      const recent = chosenPlan.versions.filter((v, i, all) => v.effective_from <= now && (all[i + 1]?.effective_from ?? Infinity) > now - DAY_MS);
      const shown = input.amount_minor === undefined ? versionAt(chosenPlan, now).price_minor : input.amount_minor;
      const priced = [...recent].reverse().find(v => v.price_minor === shown);
      if (!priced) throw new AppError(409, 'The price of this plan has changed. Please check the new price.');
      const chosen = typeof input.method_id === 'string' ? await api.paymentMethod(input.method_id) : null;
      if (!chosen || !chosen.active) throw new AppError(400, 'Choose a payment method');
      const method = chosen.name, bank = chosen.kind === 'bank';
      const trxId = String(input.trx_id ?? '').trim().toUpperCase();
      if (bank ? !/^[A-Z0-9-]{4,30}$/.test(trxId) : !/^[A-Z0-9]{6,20}$/.test(trxId)) {
        throw new AppError(400, bank ? 'Reference number must be 4–30 letters, digits or dashes' : 'Transaction ID must be 6–20 letters or digits');
      }
      let sender;
      if (bank) sender = cleanText(String(input.sender ?? ''), 'account you paid from', 3, 80);
      else {
        sender = String(input.sender ?? '').replace(/[\s-]/g, '');
        if (sender.startsWith('+880')) sender = '0' + sender.slice(4);
        // Rocket account numbers have one extra digit after the 11-digit mobile number.
        if (!/^01[3-9]\d{8}\d?$/.test(sender)) throw new AppError(400, 'Enter the mobile number you paid from');
      }
      try {
        return await db.transaction(async () => {
          await db.lock(`tenant:${tenantId}`);
          await api.subscription(tenantId);
          if (await api.isSuspended(tenantId)) throw new AppError(403, 'Account suspended');
          if (await db.one("SELECT 1 AS x FROM payments WHERE tenant_id=? AND status='pending'", [tenantId])) {
            throw new AppError(409, 'You already have a payment waiting for verification');
          }
          if (await db.one('SELECT 1 AS x FROM payments WHERE method=? AND trx_id=?', [method, trxId])) {
            throw new AppError(409, 'This transaction ID has already been submitted');
          }
          const id = randomUUID();
          await db.run(`INSERT INTO payments(id,tenant_id,plan,amount_minor,days,method,method_id,trx_id,sender_enc,status,reason,created_at,decided_at)
            VALUES(?,?,?,?,?,?,?,?,?,'pending',NULL,?,NULL)`,
          [id, tenantId, plan, priced.price_minor, priced.days, method, chosen.id, trxId, vault.seal(sender, `payment:${tenantId}:${id}`), at()]);
          await api.audit(tenantId, 'payment_submitted', id);
          return api.payment(id);
        });
      } catch (error) {
        // A parallel submission of the same TrxID (another seller) loses the unique-index race.
        if (isUniqueViolation(error)) throw new AppError(409, 'This transaction ID has already been submitted');
        throw error;
      }
    },
    // ---- Payment methods the admin sets up; sellers see the active ones on the Subscription page ----
    async listPaymentMethods({ activeOnly = false } = {}) {
      return db.all(`SELECT id,kind,name,account_number,account_name,branch,district,note,active,created_at FROM payment_methods
        ${activeOnly ? 'WHERE active' : ''} ORDER BY created_at, id`);
    },
    paymentMethod: id => db.one('SELECT id,kind,name,account_number,account_name,branch,district,note,active FROM payment_methods WHERE id=?', [id]),
    /** Creates a payment method, or updates one when input.id is given. */
    async savePaymentMethod(input) {
      objectKeys(input, ['id', 'kind', 'name', 'account_number', 'account_name', 'branch', 'district', 'note', 'active']);
      const kind = input.kind;
      if (kind !== 'mobile' && kind !== 'bank') throw new AppError(400, 'Choose mobile banking or bank account');
      const optional = (value, label, max) => value === undefined || value === '' ? '' : cleanText(String(value), label, 1, max);
      const bank = kind === 'bank';
      const m = {
        kind,
        name: cleanText(String(input.name ?? ''), bank ? 'bank name' : 'method name', 1, bank ? 100 : 60),
        account_number: String(input.account_number ?? '').trim(),
        account_name: bank ? cleanText(String(input.account_name ?? ''), 'account name', 1, 100) : optional(input.account_name, 'account name', 100),
        branch: bank ? cleanText(String(input.branch ?? ''), 'branch name', 1, 100) : '',
        district: bank ? cleanText(String(input.district ?? ''), 'district', 1, 60) : '',
        note: optional(input.note, 'note', 500),
        active: input.active === undefined ? true : input.active,
      };
      if (typeof m.active !== 'boolean') throw new AppError(400, 'Invalid status');
      if (bank ? !/^[0-9A-Za-z][0-9A-Za-z -]{3,33}$/.test(m.account_number) : !/^\+?[0-9][0-9 -]{4,24}$/.test(m.account_number)) {
        throw new AppError(400, bank ? 'Enter a valid bank account number' : 'Enter a valid account number');
      }
      const values = [m.kind, m.name, m.account_number, m.account_name, m.branch, m.district, m.note, m.active];
      if (input.id !== undefined) {
        if (typeof input.id !== 'string' || !await api.paymentMethod(input.id)) throw new AppError(404, 'Payment method not found');
        await db.run(`UPDATE payment_methods SET kind=?,name=?,account_number=?,account_name=?,branch=?,district=?,note=?,active=?
          WHERE id=?`, [...values, input.id]);
        return api.paymentMethod(input.id);
      }
      if ((await db.one('SELECT COUNT(*)::int AS n FROM payment_methods')).n >= 20) throw new AppError(400, 'You can have up to 20 payment methods');
      const id = randomUUID();
      await db.run(`INSERT INTO payment_methods(id,kind,name,account_number,account_name,branch,district,note,active,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`, [id, ...values, at()]);
      return api.paymentMethod(id);
    },
    async deletePaymentMethod(id) {
      // Past payments keep the method's name, so deleting a method never changes payment history.
      if (!await db.run('DELETE FROM payment_methods WHERE id=?', [id])) throw new AppError(404, 'Payment method not found');
      return { deleted: id };
    },
    async payment(id) {
      const row = await db.one('SELECT * FROM payments WHERE id=?', [id]);
      if (!row) throw new AppError(404, 'Payment not found');
      const { sender_enc, ...rest } = row;
      return { ...rest, sender: vault.open(sender_enc, `payment:${row.tenant_id}:${row.id}`) };
    },
    // ---- Platform settings the admin edits (kept in metadata under "setting:") ----
    async platformSetting(key) {
      return (await db.one('SELECT value FROM metadata WHERE key=?', [`setting:${key}`]))?.value ?? '';
    },
    async setSupportEmail(value) {
      const email = String(value ?? '').trim();
      if (email && !validEmail(email)) throw new AppError(400, 'Enter a valid email address');
      await db.run(`INSERT INTO metadata(key,value) VALUES('setting:support_email',?)
        ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [email]);
      return { support_email: email };
    },

    // ---- Website inquiries (contact form) ----
    async createInquiry(input) {
      objectKeys(input, ['name', 'email', 'message']);
      const name = cleanText(String(input.name ?? ''), 'name', 2, 80);
      const email = String(input.email ?? '').trim();
      if (!validEmail(email)) throw new AppError(400, 'Enter a valid email address');
      const message = cleanText(String(input.message ?? ''), 'message', 10, 2000);
      // A flood of unanswered messages is refused rather than filling the database.
      if (Number((await db.one("SELECT COUNT(*) AS n FROM inquiries WHERE status='new'")).n) >= 1000) {
        throw new AppError(503, 'We cannot take new messages right now. Please try again later.');
      }
      const id = randomUUID(), now = at();
      const seal = (value, field) => vault.seal(value, `inquiry:${id}:${field}`);
      await db.run(`INSERT INTO inquiries(id,name_enc,email_enc,message_enc,replies_enc,status,created_at,updated_at)
        VALUES(?,?,?,?,NULL,'new',?,?)`, [id, seal(name, 'name'), seal(email, 'email'), seal(message, 'message'), now, now]);
      return { id };
    },
    async inquiry(id) {
      const row = await db.one('SELECT * FROM inquiries WHERE id=?', [id]);
      if (!row) throw new AppError(404, 'Inquiry not found');
      const open = field => vault.open(row[`${field}_enc`], `inquiry:${row.id}:${field}`);
      return { id: row.id, name: open('name'), email: open('email'), message: open('message'),
        replies: row.replies_enc ? JSON.parse(open('replies')) : [], status: row.status, created_at: row.created_at, updated_at: row.updated_at };
    },
    async listInquiries({ status = null } = {}) {
      if (status && !['new', 'replied', 'closed'].includes(status)) throw new AppError(400, 'Invalid status');
      const rows = await db.all(`SELECT id FROM inquiries ${status ? 'WHERE status=?' : ''} ORDER BY created_at DESC LIMIT 200`, status ? [status] : []);
      return Promise.all(rows.map(r => api.inquiry(r.id)));
    },
    inquiryCounts: async () => Object.fromEntries((await db.all('SELECT status, COUNT(*) AS n FROM inquiries GROUP BY status')).map(r => [r.status, Number(r.n)])),
    /** Records a reply that has been emailed to the sender. */
    async addInquiryReply(id, text) {
      return db.transaction(async () => {
        const current = await api.inquiry(id);
        const replies = [...current.replies, { text, at: at() }];
        await db.run("UPDATE inquiries SET replies_enc=?, status='replied', updated_at=? WHERE id=?",
          [vault.seal(JSON.stringify(replies), `inquiry:${id}:replies`), at(), id]);
        return api.inquiry(id);
      });
    },
    async setInquiryStatus(id, status) {
      if (!['new', 'replied', 'closed'].includes(status)) throw new AppError(400, 'Invalid status');
      if (!await db.run('UPDATE inquiries SET status=?, updated_at=? WHERE id=?', [status, at(), id])) throw new AppError(404, 'Inquiry not found');
      return api.inquiry(id);
    },
    async deleteInquiry(id) {
      if (!await db.run('DELETE FROM inquiries WHERE id=?', [id])) throw new AppError(404, 'Inquiry not found');
      return { deleted: id };
    },

    // ---- Plans (admin edits; sellers and visitors see the plans in force now) ----
    async publicPlans() {
      return (await loadPlans()).filter(p => !p.archived).map(p => planView(p)).filter(Boolean);
    },
    async listPlansAdmin() {
      const plans = await loadPlans({ fresh: true }), now = Date.now();
      const counts = Object.fromEntries((await db.all(`SELECT plan, COUNT(*) AS n FROM subscriptions
        WHERE plan<>'free' AND expires_at > ? GROUP BY plan`, [now])).map(r => [r.plan, Number(r.n)]));
      return plans.map(p => ({ id: p.id, position: p.position, archived: p.archived, featured: p.featured,
        current: versionView(versionAt(p, now)), scheduled: p.versions.filter(v => v.effective_from > now).map(versionView),
        active_subscribers: p.id === 'free' ? null : counts[p.id] ?? 0 }));
    },
    /** A change to a plan (name, price, days, AI replies, features) from a start date: today or later. */
    async changePlan(planId, input) {
      objectKeys(input, ['name', 'price_minor', 'days', 'ai_replies', 'features', 'starts_on']);
      const fields = planFields(input, planId === 'free');
      const from = startTime(input.starts_on);
      return db.transaction(async () => {
        await db.lock('plans');
        if (!await db.one('SELECT 1 AS x FROM plans WHERE id=?', [planId])) throw new AppError(404, 'Plan not found');
        // A new change for the same start day replaces the one scheduled before.
        if (from > Date.now()) await db.run('DELETE FROM plan_versions WHERE plan_id=? AND effective_from=?', [planId, from]);
        await insertVersion(planId, fields, from);
        planCache = null;
        return (await api.listPlansAdmin()).find(p => p.id === planId);
      });
    },
    async createPlan(input) {
      objectKeys(input, ['name', 'price_minor', 'days', 'ai_replies', 'features', 'starts_on']);
      const fields = planFields(input, false);
      const from = startTime(input.starts_on);
      const base = fields.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20);
      return db.transaction(async () => {
        await db.lock('plans');
        const existing = await db.all('SELECT id, position FROM plans');
        if (existing.length >= 12) throw new AppError(400, 'At most 12 plans');
        const ids = new Set(existing.map(p => p.id));
        const stem = /^[a-z]/.test(base) && base.length >= 2 ? base : 'plan';
        let id = stem;
        for (let n = 2; ids.has(id) || id === 'free'; n++) id = `${stem}-${n}`;
        await db.run('INSERT INTO plans(id,position,archived,featured,created_at) VALUES(?,?,FALSE,FALSE,?)',
          [id, Math.max(0, ...existing.map(p => p.position)) + 1, at()]);
        await insertVersion(id, fields, from);
        planCache = null;
        return (await api.listPlansAdmin()).find(p => p.id === id);
      });
    },
    /** Show/hide a plan for new purchases, mark it "Most popular", or change its place in the list. */
    async updatePlanSettings(planId, input) {
      objectKeys(input, ['archived', 'featured', 'position']);
      for (const key of ['archived', 'featured']) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new AppError(400, 'Invalid switch');
      if (input.position !== undefined && (!Number.isSafeInteger(input.position) || input.position < 1 || input.position > 99)) throw new AppError(400, 'Position must be 1–99');
      if (planId === 'free' && input.archived) throw new AppError(400, 'The Free plan cannot be hidden');
      return db.transaction(async () => {
        await db.lock('plans');
        const row = await db.one('SELECT * FROM plans WHERE id=?', [planId]);
        if (!row) throw new AppError(404, 'Plan not found');
        if (input.featured) await db.run('UPDATE plans SET featured=FALSE WHERE id<>?', [planId]);
        await db.run('UPDATE plans SET archived=?, featured=?, position=? WHERE id=?',
          [input.archived ?? row.archived, input.featured ?? row.featured, input.position ?? row.position, planId]);
        planCache = null;
        return (await api.listPlansAdmin()).find(p => p.id === planId);
      });
    },
    /** Cancels a change that has not started yet. */
    async cancelPlanChange(planId, versionId) {
      const removed = await db.run('DELETE FROM plan_versions WHERE id=? AND plan_id=? AND effective_from > ?', [versionId, planId, Date.now()]);
      if (!removed) throw new AppError(404, 'No scheduled change to cancel');
      planCache = null;
      return { cancelled: versionId };
    },

    // ---- AI providers (admin) ----
    /** For the admin page: never the key, only whether one is saved and its last 4 characters. */
    async listAiProviders() {
      const rows = new Map((await db.all('SELECT * FROM ai_providers')).map(r => [r.provider, r]));
      return Object.keys(PROVIDERS).map((provider, i) => {
        const r = rows.get(provider);
        const key = r?.key_enc ? vault.open(r.key_enc, `ai-key:${provider}`) : '';
        return { provider, label: PROVIDERS[provider].label, default_model: PROVIDERS[provider].defaultModel,
          model: r?.model || '', position: r?.position ?? i + 1, enabled: Boolean(r?.enabled), has_key: Boolean(key),
          key_hint: key ? `••••${key.slice(-4)}` : '', updated_at: r?.updated_at || null };
      }).sort((a, b) => a.position - b.position);
    },
    async saveAiProvider(input) {
      objectKeys(input, ['provider', 'api_key', 'model', 'position', 'enabled']);
      const provider = String(input.provider || '');
      if (!PROVIDERS[provider]) throw new AppError(400, 'Unknown AI provider');
      const model = normalizeModel(provider, input.model);
      if (model && !validModel(provider, model)) {
        throw new AppError(400, provider === 'gemini' ? 'Gemini model names look like gemini-…-flash (small letters, numbers, dots and dashes)'
          : 'Model name can use letters, numbers, dots, dashes, slashes and colons only');
      }
      const position = Number(input.position ?? 1);
      const most = Object.keys(PROVIDERS).length;
      if (!Number.isSafeInteger(position) || position < 1 || position > most) throw new AppError(400, `Order must be 1 to ${most}`);
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new AppError(400, 'Invalid switch');
      const key = input.api_key === undefined || input.api_key === '' ? null : String(input.api_key).trim();
      if (key !== null && !/^[\x21-\x7e]{10,300}$/.test(key)) throw new AppError(400, 'That does not look like an API key');
      const current = await db.one('SELECT * FROM ai_providers WHERE provider=?', [provider]);
      const keyEnc = key !== null ? vault.seal(key, `ai-key:${provider}`) : current?.key_enc ?? null;
      const enabled = input.enabled ?? Boolean(current?.enabled);
      if (enabled && !keyEnc) throw new AppError(400, 'Add an API key before turning this provider on');
      if (enabled && provider !== 'anthropic' && !model) throw new AppError(400, 'Enter the model name for this provider');
      await db.run(`INSERT INTO ai_providers(provider,key_enc,model,position,enabled,updated_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT (provider) DO UPDATE SET key_enc=excluded.key_enc, model=excluded.model, position=excluded.position,
        enabled=excluded.enabled, updated_at=excluded.updated_at`, [provider, keyEnc, model, position, enabled, at()]);
      aiCache = null;
      return (await api.listAiProviders()).find(p => p.provider === provider);
    },
    async deleteAiKey(provider) {
      if (!PROVIDERS[provider]) throw new AppError(400, 'Unknown AI provider');
      await db.run('UPDATE ai_providers SET key_enc=NULL, enabled=FALSE, updated_at=? WHERE provider=?', [at(), provider]);
      aiCache = null;
      return { status: 'removed' };
    },
    /** Server only: switched-on providers with their decrypted keys, in the admin's order (cached for 30 seconds). */
    async aiProvidersForUse() {
      if (aiCache && aiCache.until > Date.now()) return aiCache.list;
      const list = (await db.all('SELECT * FROM ai_providers WHERE enabled=TRUE AND key_enc IS NOT NULL ORDER BY position, provider'))
        .map(r => ({ provider: r.provider, apiKey: vault.open(r.key_enc, `ai-key:${r.provider}`), model: r.model || PROVIDERS[r.provider].defaultModel }));
      aiCache = { list, until: Date.now() + 30000 };
      return list;
    },
    /** One provider with its key, for the admin's "Check key" button. */
    async aiProviderForCheck(provider) {
      const r = await db.one('SELECT * FROM ai_providers WHERE provider=?', [provider]);
      if (!r?.key_enc) throw new AppError(400, 'Save an API key first');
      return { provider, apiKey: vault.open(r.key_enc, `ai-key:${provider}`), model: r.model || PROVIDERS[provider].defaultModel };
    },

    // ---- Seller offers (discounts the code applies; see src/offers.mjs) ----
    async listOffers(tenantId) {
      return (await db.all('SELECT * FROM offers WHERE tenant_id=? ORDER BY starts_at DESC, created_at DESC LIMIT 100', [tenantId])).map(o => ({
        id: o.id, name: o.name, kind: o.kind, value: Number(o.value), skus: JSON.parse(o.skus), min_order_minor: Number(o.min_order_minor),
        code: o.code || '', starts_at: Number(o.starts_at), ends_at: Number(o.ends_at), active: Boolean(o.active),
      }));
    },
    /** Creates an offer, or changes one when id is given. Amounts are in paisa, times in ms. */
    async saveOffer(tenantId, input, id = null) {
      objectKeys(input, ['name', 'kind', 'value', 'skus', 'min_order_minor', 'code', 'starts_at', 'ends_at', 'active']);
      const name = cleanText(String(input.name ?? ''), 'offer name', 2, 60);
      const kind = input.kind;
      if (!OFFER_KINDS.includes(kind)) throw new AppError(400, 'Choose what the offer gives');
      const value = kind === 'free_delivery' ? 0 : input.value;
      if (kind === 'percent' && !(Number.isSafeInteger(value) && value >= 1 && value <= 90)) throw new AppError(400, 'Percent off must be a whole number from 1 to 90');
      if (kind === 'amount' && !(Number.isSafeInteger(value) && value >= 100 && value <= 10_000_000)) throw new AppError(400, 'Taka off must be at least 1 taka');
      const minOrder = input.min_order_minor ?? 0;
      if (!Number.isSafeInteger(minOrder) || minOrder < 0 || minOrder > 100_000_000) throw new AppError(400, 'Invalid minimum order');
      const code = normalizeCode(input.code);
      if (code && !validCode(code)) throw new AppError(400, 'Coupon code: 3-20 letters, numbers, - or _');
      const { starts_at: starts, ends_at: ends } = input;
      if (!Number.isSafeInteger(starts) || !Number.isSafeInteger(ends) || ends <= starts) throw new AppError(400, 'The offer must end after it starts');
      if (ends - starts > 366 * DAY_MS) throw new AppError(400, 'An offer can run for at most one year');
      if (!id && ends <= Date.now()) throw new AppError(400, 'The end time is already past');
      if (input.active !== undefined && typeof input.active !== 'boolean') throw new AppError(400, 'Invalid switch');
      const products = new Set((await api.listProducts(tenantId)).map(p => p.sku));
      const skus = input.skus ?? [];
      if (!Array.isArray(skus) || skus.length > 200 || skus.some(s => typeof s !== 'string' || !products.has(s))) throw new AppError(400, 'Choose products from your catalogue');
      const values = [name, kind, value, JSON.stringify([...new Set(skus)]), minOrder, code || null, starts, ends, input.active ?? true, at()];
      return db.transaction(async () => {
        await db.lock(`offers:${tenantId}`);
        if (code && await db.one('SELECT 1 AS x FROM offers WHERE tenant_id=? AND code=? AND id<>?', [tenantId, code, id || ''])) {
          throw new AppError(409, 'Another offer already uses this coupon code');
        }
        if (id) {
          const changed = await db.run(`UPDATE offers SET name=?,kind=?,value=?,skus=?,min_order_minor=?,code=?,starts_at=?,ends_at=?,active=?,updated_at=?
            WHERE tenant_id=? AND id=?`, [...values, tenantId, id]);
          if (!changed) throw new AppError(404, 'Offer not found');
        } else {
          if (Number((await db.one('SELECT COUNT(*) AS n FROM offers WHERE tenant_id=?', [tenantId])).n) >= MAX_OFFERS) {
            throw new AppError(409, `At most ${MAX_OFFERS} offers. Delete old ones first.`);
          }
          id = randomUUID();
          await db.run(`INSERT INTO offers(name,kind,value,skus,min_order_minor,code,starts_at,ends_at,active,updated_at,id,tenant_id,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...values, id, tenantId, at()]);
        }
        await api.audit(tenantId, 'offer_saved', id);
        return (await api.listOffers(tenantId)).find(o => o.id === id);
      });
    },
    async deleteOffer(tenantId, id) {
      if (!await db.run('DELETE FROM offers WHERE tenant_id=? AND id=?', [tenantId, id])) throw new AppError(404, 'Offer not found');
      await api.audit(tenantId, 'offer_deleted', id);
    },

    // ---- Per-shop bot settings ----
    async botSettings(tenantId) {
      const r = await db.one('SELECT ai_moderator,instructions,bot_enabled FROM bot_settings WHERE tenant_id=?', [tenantId]);
      return { bot_enabled: r ? Boolean(r.bot_enabled) : true, ai_moderator: r ? Boolean(r.ai_moderator) : true, instructions: r?.instructions ?? '' };
    },
    async saveBotSettings(tenantId, input) {
      objectKeys(input, ['ai_moderator', 'instructions', 'bot_enabled']);
      const current = await api.botSettings(tenantId);
      if (input.ai_moderator !== undefined && typeof input.ai_moderator !== 'boolean') throw new AppError(400, 'Invalid switch');
      if (input.bot_enabled !== undefined && typeof input.bot_enabled !== 'boolean') throw new AppError(400, 'Invalid switch');
      const botEnabled = input.bot_enabled ?? current.bot_enabled;
      const instructions = input.instructions === undefined ? current.instructions : String(input.instructions).trim();
      if (instructions.length > 1000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(instructions)) throw new AppError(400, 'Notes for the AI must be at most 1000 characters');
      const aiModerator = input.ai_moderator ?? current.ai_moderator;
      await db.run(`INSERT INTO bot_settings(tenant_id,ai_moderator,instructions,bot_enabled,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT (tenant_id) DO UPDATE SET ai_moderator=excluded.ai_moderator, instructions=excluded.instructions,
        bot_enabled=excluded.bot_enabled, updated_at=excluded.updated_at`,
      [tenantId, aiModerator, instructions, botEnabled, at()]);
      await api.audit(tenantId, botEnabled === current.bot_enabled ? 'bot_settings_changed' : (botEnabled ? 'bot_turned_on' : 'bot_turned_off'), tenantId);
      return api.botSettings(tenantId);
    },

    // ---- Facebook Pages connected by sellers ----
    /** The seller's connected Page (never the token). */
    messengerPage: tenantId => db.one('SELECT page_id,page_name,connected_at FROM messenger_pages WHERE tenant_id=?', [tenantId]),
    /** Page -> seller and decrypted token; used only on the server to route webhooks and send replies. */
    async messengerPageById(pageId) {
      const row = await db.one('SELECT * FROM messenger_pages WHERE page_id=?', [pageId]);
      return row ? { page_id: row.page_id, tenant_id: row.tenant_id, page_name: row.page_name,
        token: vault.open(row.token_enc, `messenger-page:${row.tenant_id}:${row.page_id}`) } : null;
    },
    /** Connects a Page to a seller; returns the seller's previous Page (with token) if it was a different one. */
    async connectMessengerPage(tenantId, { page_id, page_name, token }) {
      if (!/^\d{1,64}$/.test(String(page_id)) || typeof token !== 'string' || !token) throw new AppError(400, 'Invalid Page');
      const name = String(page_name || '').trim().slice(0, 200) || `Page ${page_id}`;
      return db.transaction(async () => {
        await db.lock(`messenger-page:${page_id}`);
        const owner = await db.one('SELECT tenant_id FROM messenger_pages WHERE page_id=?', [page_id]);
        if (owner && owner.tenant_id !== tenantId) throw new AppError(409, 'This Facebook Page is already connected to another GrowUp AI shop.');
        const previous = await db.one('SELECT page_id FROM messenger_pages WHERE tenant_id=?', [tenantId]);
        const old = previous && previous.page_id !== page_id ? await api.messengerPageById(previous.page_id) : null;
        await db.run('DELETE FROM messenger_pages WHERE tenant_id=?', [tenantId]);
        await db.run('INSERT INTO messenger_pages(page_id,tenant_id,page_name,token_enc,connected_at) VALUES(?,?,?,?,?)',
          [page_id, tenantId, name, vault.seal(token, `messenger-page:${tenantId}:${page_id}`), at()]);
        await api.audit(tenantId, 'messenger_page_connected', page_id);
        return old;
      });
    },
    /** Removes the seller's Page; returns it (with token) so the caller can unsubscribe it at Facebook. */
    async disconnectMessengerPage(tenantId, actor = 'seller') {
      return db.transaction(async () => {
        const row = await db.one('SELECT page_id FROM messenger_pages WHERE tenant_id=?', [tenantId]);
        if (!row) return null;
        const page = await api.messengerPageById(row.page_id);
        await db.run('DELETE FROM messenger_pages WHERE tenant_id=?', [tenantId]);
        await api.audit(tenantId, `messenger_page_disconnected_by_${actor}`, row.page_id);
        return page;
      });
    },
    listMessengerPages: () => db.all(`SELECT m.page_id,m.page_name,m.tenant_id,m.connected_at,t.name AS shop
      FROM messenger_pages m JOIN tenants t ON t.id=m.tenant_id ORDER BY m.connected_at DESC`),
    /** Sellers with Messenger work waiting (incoming events or replies to send). */
    pendingMessengerTenants: async () => (await db.all(`SELECT tenant_id FROM inbox WHERE status='pending'
      UNION SELECT tenant_id FROM outbox WHERE status='pending' LIMIT 50`)).map(r => r.tenant_id),
    async listPayments({ tenantId = null, status = null } = {}) {
      if (status && !['pending', 'approved', 'rejected'].includes(status)) throw new AppError(400, 'Invalid status');
      const where = [], params = [];
      if (tenantId) { where.push('tenant_id=?'); params.push(tenantId); }
      if (status) { where.push('status=?'); params.push(status); }
      const rows = await db.all(`SELECT id FROM payments ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY created_at DESC LIMIT 200`, params);
      return Promise.all(rows.map(row => api.payment(row.id)));
    },
    async decidePayment(id, decision, reason = null) {
      if (!['approve', 'reject'].includes(decision)) throw new AppError(400, 'Invalid decision');
      const note = decision === 'reject' ? cleanText(reason, 'reason', 3, 200) : null;
      return db.transaction(async () => {
        const locked = await db.one('SELECT tenant_id,status FROM payments WHERE id=? FOR UPDATE', [id]);
        if (!locked) throw new AppError(404, 'Payment not found');
        if (locked.status !== 'pending') throw new AppError(409, 'Payment already decided');
        await db.lock(`tenant:${locked.tenant_id}`);
        const current = await api.payment(id);
        if (decision === 'approve') {
          const sub = await api.subscription(current.tenant_id);
          const start = sub.effective_plan === current.plan && sub.expires_at ? sub.expires_at : Date.now();
          await db.run('UPDATE subscriptions SET plan=?, expires_at=?, updated_at=? WHERE tenant_id=?',
            [current.plan, start + (current.days || PLAN_DAYS) * DAY_MS, at(), current.tenant_id]);
        }
        await db.run('UPDATE payments SET status=?, reason=?, decided_at=? WHERE id=?',
          [decision === 'approve' ? 'approved' : 'rejected', note, at(), id]);
        await api.audit(current.tenant_id, `payment_${decision === 'approve' ? 'approved' : 'rejected'}`, id);
        return api.payment(id);
      });
    },
    /** Admin: set a plan for a number of days (free ignores days). */
    async setPlan(tenantId, plan, days = PLAN_DAYS) {
      if (!versionAt((await loadPlans({ fresh: true })).find(p => p.id === plan))) throw new AppError(400, 'Invalid plan');
      if (plan !== 'free' && (!Number.isSafeInteger(days) || days < 1 || days > 366)) throw new AppError(400, 'Days must be 1–366');
      await api.subscription(tenantId);
      await db.run('UPDATE subscriptions SET plan=?, expires_at=?, updated_at=? WHERE tenant_id=?',
        [plan, plan === 'free' ? null : Date.now() + days * DAY_MS, at(), tenantId]);
      await api.audit(tenantId, `plan_set_${plan}`, tenantId);
      return api.subscription(tenantId);
    },
    async setSuspended(tenantId, suspended, reason = null) {
      const note = suspended ? cleanText(reason, 'reason', 3, 200) : null;
      await api.subscription(tenantId);
      await db.run('UPDATE subscriptions SET status=?, suspended_reason=?, updated_at=? WHERE tenant_id=?',
        [suspended ? 'suspended' : 'active', note, at(), tenantId]);
      await api.audit(tenantId, suspended ? 'seller_suspended' : 'seller_reactivated', tenantId);
      return api.subscription(tenantId);
    },
    async sellerStats(tenantId) {
      const row = await db.one(`SELECT
        (SELECT COUNT(*)::int FROM products WHERE tenant_id=? AND NOT deleted) AS products,
        (SELECT COUNT(*)::int FROM orders WHERE tenant_id=?) AS orders,
        (SELECT COUNT(*)::int FROM conversations WHERE tenant_id=?) AS conversations`, [tenantId, tenantId, tenantId]);
      return { products: row.products, orders: row.orders, conversations: row.conversations };
    },
    // ---- Seller-written bot replies ----
    /** { key: { en, bn } } with only the texts the seller has rewritten. */
    async botReplies(tenantId) {
      const out = {};
      for (const row of await db.all('SELECT key,language,text FROM bot_replies WHERE tenant_id=?', [tenantId])) {
        (out[row.key] ||= {})[row.language] = row.text;
      }
      return out;
    },
    /** Saves the seller's wording for one reply; an empty text goes back to the built-in reply. */
    async setBotReply(tenantId, key, texts, allowedKeys) {
      if (!allowedKeys.includes(key)) throw new AppError(400, 'Unknown reply');
      objectKeys(texts, ['en', 'bn']);
      for (const language of ['en', 'bn']) {
        const value = texts[language];
        if (value === undefined) continue;
        if (typeof value !== 'string') throw new AppError(400, 'Invalid reply text');
        if (!value.trim()) {
          await db.run('DELETE FROM bot_replies WHERE tenant_id=? AND key=? AND language=?', [tenantId, key, language]);
          continue;
        }
        const text = cleanText(value, 'reply text', 1, 1000);
        await db.run(`INSERT INTO bot_replies(tenant_id,key,language,text,updated_at) VALUES(?,?,?,?,?)
          ON CONFLICT(tenant_id,key,language) DO UPDATE SET text=excluded.text, updated_at=excluded.updated_at`,
        [tenantId, key, language, text, at()]);
      }
      await api.audit(tenantId, 'bot_reply_saved', key);
      return api.botReplies(tenantId);
    },
    // ---- Seller keyword rules: "when a customer writes X, reply Y" ----
    async botRules(tenantId) {
      return (await db.all('SELECT id,keywords,reply,created_at FROM bot_rules WHERE tenant_id=? ORDER BY created_at DESC, id', [tenantId]))
        .map(row => ({ ...row, keywords: JSON.parse(row.keywords) }));
    },
    async saveBotRule(tenantId, input) {
      objectKeys(input, ['id', 'keywords', 'reply']);
      if (!Array.isArray(input.keywords) || input.keywords.length < 1 || input.keywords.length > 10) throw new AppError(400, 'Add 1 to 10 keywords');
      const keywords = [...new Set(input.keywords.map(word => cleanText(word, 'keyword', 1, 60).toLowerCase()))];
      const reply = cleanText(input.reply, 'reply', 1, 1000);
      if (input.id !== undefined) {
        if (typeof input.id !== 'string') throw new AppError(400, 'Invalid rule');
        const changed = await db.run('UPDATE bot_rules SET keywords=?, reply=? WHERE tenant_id=? AND id=?', [JSON.stringify(keywords), reply, tenantId, input.id]);
        if (!changed) throw new AppError(404, 'Rule not found');
        await api.audit(tenantId, 'bot_rule_saved', input.id);
        return { id: input.id, keywords, reply };
      }
      const count = (await db.one('SELECT COUNT(*)::int AS n FROM bot_rules WHERE tenant_id=?', [tenantId])).n;
      if (count >= 50) throw new AppError(400, 'You can have up to 50 keyword replies');
      const id = randomUUID();
      await db.run('INSERT INTO bot_rules(id,tenant_id,keywords,reply,created_at) VALUES(?,?,?,?,?)', [id, tenantId, JSON.stringify(keywords), reply, at()]);
      await api.audit(tenantId, 'bot_rule_saved', id);
      return { id, keywords, reply };
    },
    async deleteBotRule(tenantId, id) {
      const changed = await db.run('DELETE FROM bot_rules WHERE tenant_id=? AND id=?', [tenantId, id]);
      if (!changed) throw new AppError(404, 'Rule not found');
      await api.audit(tenantId, 'bot_rule_deleted', id);
      return { deleted: id };
    },
    /** Readiness probe for the hosting platform. */
    async ping() { await db.one('SELECT 1 AS ok'); return true; },
    close: () => db.close(),
  };
  return api;
}
