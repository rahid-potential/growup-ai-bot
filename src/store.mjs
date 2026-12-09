import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { AppError, createVault, cleanText, hash, newToken, validProduct } from './security.mjs';
import { DAY_MS, PAID_PLANS, PAYMENT_METHODS, PLAN_DAYS, PLANS, usageMonth } from './plans.mjs';

export function createStore(dbPath, dataKey) {
  const vault = createVault(dataKey);
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') chmodSync(dbPath, 0o600);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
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
      expires_at INTEGER NOT NULL, state_enc TEXT NOT NULL, stage TEXT NOT NULL,
      created_at TEXT NOT NULL, UNIQUE(tenant_id,id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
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
      total_minor INTEGER NOT NULL, customer_enc TEXT NOT NULL,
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
      sender_enc TEXT NOT NULL, conversation_id TEXT NOT NULL, last_inbound INTEGER NOT NULL,
      PRIMARY KEY(tenant_id,page_id,sender_hash),
      FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id)
    );
    CREATE TABLE IF NOT EXISTS inbox (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
      provider_event_id TEXT NOT NULL, event_enc TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
      UNIQUE(tenant_id,provider_event_id)
    );
    CREATE TABLE IF NOT EXISTS outbox (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
      inbox_id TEXT UNIQUE REFERENCES inbox(id), payload_enc TEXT NOT NULL,
      status TEXT NOT NULL, created_at TEXT NOT NULL,
      FOREIGN KEY(tenant_id,conversation_id) REFERENCES conversations(tenant_id,id)
    );
    CREATE TABLE IF NOT EXISTS subscriptions (
      tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
      plan TEXT NOT NULL CHECK(plan IN ('free','basic','pro')), expires_at INTEGER,
      status TEXT NOT NULL CHECK(status IN ('active','suspended')), suspended_reason TEXT,
      ai_month TEXT NOT NULL, ai_used INTEGER NOT NULL CHECK(ai_used >= 0), updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id),
      plan TEXT NOT NULL CHECK(plan IN ('basic','pro')), amount_minor INTEGER NOT NULL CHECK(amount_minor > 0),
      method TEXT NOT NULL CHECK(method IN ('bkash','nagad')), trx_id TEXT NOT NULL, sender_enc TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected')), reason TEXT,
      created_at TEXT NOT NULL, decided_at TEXT, UNIQUE(method,trx_id)
    );
    CREATE INDEX IF NOT EXISTS payments_status ON payments(status,created_at);
    CREATE TABLE IF NOT EXISTS product_images (
      tenant_id TEXT NOT NULL, sku TEXT NOT NULL, mime TEXT NOT NULL CHECK(mime IN ('image/png','image/jpeg','image/webp')),
      data BLOB NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(tenant_id,sku),
      FOREIGN KEY(tenant_id,sku) REFERENCES products(tenant_id,sku)
    );
    CREATE INDEX IF NOT EXISTS messages_conversation ON messages(tenant_id,conversation_id,created_at);
    CREATE INDEX IF NOT EXISTS orders_tenant ON orders(tenant_id,created_at);
  `);
  const existingKeyCheck = db.prepare('SELECT value FROM metadata WHERE key=?').get('key_check');
  if (existingKeyCheck) {
    try { if (vault.open(existingKeyCheck.value, 'database-key-check') !== 'growup-v1') throw new Error(); }
    catch { db.close(); throw new Error('DATA_KEY does not match this database. Restore the original key.'); }
  } else {
    db.prepare('INSERT INTO metadata(key,value) VALUES(?,?)').run('key_check', vault.seal('growup-v1', 'database-key-check'));
  }
  // An interrupted external send has an uncertain outcome and is never automatically retried.
  db.exec("UPDATE outbox SET status='needs_review' WHERE status='sending'");
  const at = () => new Date().toISOString();
  const product = row => {
    if (!row) return null;
    const { image_version, ...rest } = row;
    return { ...rest, keywords: JSON.parse(row.keywords), has_image: Boolean(image_version), image_version: image_version || null };
  };
  const PRODUCT_COLUMNS = `p.sku,p.name,p.variant,p.price_minor,p.stock,p.keywords,
    (SELECT updated_at FROM product_images i WHERE i.tenant_id=p.tenant_id AND i.sku=p.sku) AS image_version`;
  const order = row => row ? { ...row, customer: vault.open(row.customer_enc, `order:${row.tenant_id}:${row.id}`), customer_enc: undefined } : null;
  const api = {
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const value = fn(); db.exec('COMMIT'); return value; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    audit(tenantId, action, subject) {
      db.prepare('INSERT INTO audit VALUES(?,?,?,?,?)').run(randomUUID(), tenantId, action, subject, at());
    },
    createTenant({ name, delivery_fee_minor = 6000 }) {
      cleanText(name, 'shop name', 1, 100);
      if (!Number.isSafeInteger(delivery_fee_minor) || delivery_fee_minor < 0 || delivery_fee_minor > 1000000) throw new AppError(400, 'Invalid delivery fee');
      const id = randomUUID(), token = newToken('s');
      db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run(id, name, hash(token), delivery_fee_minor);
      return { tenant: { id, name, delivery_fee_minor }, token };
    },
    tenant(id) { return db.prepare('SELECT id,name,delivery_fee_minor FROM tenants WHERE id=?').get(id) || null; },
    authenticateSeller(token) {
      return db.prepare('SELECT id,name,delivery_fee_minor FROM tenants WHERE token_hash=?').get(hash(token)) || null;
    },
    rotateSellerToken(tenantId) {
      const token = newToken('s');
      const changed = db.prepare('UPDATE tenants SET token_hash=? WHERE id=?').run(hash(token), tenantId).changes;
      if (!changed) throw new AppError(404, 'Seller not found');
      api.audit(tenantId, 'seller_key_rotated', tenantId);
      return token;
    },
    upsertProduct(tenantId, input) {
      const p = validProduct(input);
      db.prepare(`INSERT INTO products VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant_id,sku) DO UPDATE SET
        name=excluded.name,variant=excluded.variant,price_minor=excluded.price_minor,stock=excluded.stock,keywords=excluded.keywords`)
        .run(tenantId, p.sku, p.name, p.variant, p.price_minor, p.stock, JSON.stringify(p.keywords));
      api.audit(tenantId, 'product_saved', p.sku);
      return p;
    },
    listProducts(tenantId) { return db.prepare(`SELECT ${PRODUCT_COLUMNS} FROM products p WHERE p.tenant_id=? ORDER BY p.sku LIMIT 200`).all(tenantId).map(product); },
    getProduct(tenantId, sku) { return product(db.prepare(`SELECT ${PRODUCT_COLUMNS} FROM products p WHERE p.tenant_id=? AND p.sku=?`).get(tenantId, sku)); },
    setProductImage(tenantId, sku, mime, bytes) {
      if (!api.getProduct(tenantId, sku)) throw new AppError(404, 'Product not found');
      db.prepare(`INSERT INTO product_images VALUES(?,?,?,?,?) ON CONFLICT(tenant_id,sku) DO UPDATE SET
        mime=excluded.mime, data=excluded.data, updated_at=excluded.updated_at`).run(tenantId, sku, mime, bytes, at());
      api.audit(tenantId, 'product_image_saved', sku);
      return api.getProduct(tenantId, sku);
    },
    productImage(tenantId, sku) {
      const row = db.prepare('SELECT mime,data,updated_at FROM product_images WHERE tenant_id=? AND sku=?').get(tenantId, sku);
      return row ? { mime: row.mime, data: Buffer.from(row.data), updated_at: row.updated_at } : null;
    },
    deleteProductImage(tenantId, sku) {
      if (!api.getProduct(tenantId, sku)) throw new AppError(404, 'Product not found');
      db.prepare('DELETE FROM product_images WHERE tenant_id=? AND sku=?').run(tenantId, sku);
      api.audit(tenantId, 'product_image_removed', sku);
      return api.getProduct(tenantId, sku);
    },
    createConversation(tenantId, language = 'en') {
      if (!['en', 'bn'].includes(language)) throw new AppError(400, 'Invalid language');
      const id = randomUUID(), token = newToken('c');
      const state = { stage: 'browse', language };
      db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?,?,?)')
        .run(id, tenantId, hash(token), Date.now() + 86400000, vault.seal(state, `state:${tenantId}:${id}`), 'browse', at());
      return { conversation_id: id, token };
    },
    authenticateConversation(token) {
      return db.prepare('SELECT id,tenant_id FROM conversations WHERE token_hash=? AND expires_at>?').get(hash(token), Date.now()) || null;
    },
    conversation(tenantId, id) {
      const row = db.prepare('SELECT * FROM conversations WHERE tenant_id=? AND id=?').get(tenantId, id);
      if (!row) throw new AppError(404, 'Conversation not found');
      return { id: row.id, tenant_id: row.tenant_id, state: vault.open(row.state_enc, `state:${tenantId}:${id}`) };
    },
    saveState(tenantId, id, state) {
      const count = db.prepare('UPDATE conversations SET state_enc=?,stage=? WHERE tenant_id=? AND id=?')
        .run(vault.seal(state, `state:${tenantId}:${id}`), state.stage, tenantId, id).changes;
      if (!count) throw new AppError(404, 'Conversation not found');
    },
    listConversations(tenantId) {
      return db.prepare('SELECT id,stage,created_at FROM conversations WHERE tenant_id=? ORDER BY created_at DESC LIMIT 200')
        .all(tenantId).map(c => ({ ...c, human: c.stage === 'human' }));
    },
    revokeConversation(tenantId, id) {
      api.conversation(tenantId, id);
      db.prepare('UPDATE conversations SET token_hash=NULL WHERE tenant_id=? AND id=?').run(tenantId, id);
      api.audit(tenantId, 'session_revoked', id);
    },
    addMessage(tenantId, conversationId, role, text) {
      const id = randomUUID();
      db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)').run(id, tenantId, conversationId, role,
        vault.seal(text, `message:${tenantId}:${id}`), at());
    },
    messages(tenantId, conversationId) {
      api.conversation(tenantId, conversationId);
      return db.prepare('SELECT id,role,text_enc,created_at FROM messages WHERE tenant_id=? AND conversation_id=? ORDER BY rowid DESC LIMIT 200')
        .all(tenantId, conversationId).reverse().map(m => ({ role: m.role, text: vault.open(m.text_enc, `message:${tenantId}:${m.id}`), created_at: m.created_at }));
    },
    cachedEvent(tenantId, conversationId, eventId, bodyHash) {
      const event = db.prepare('SELECT body_hash,response_enc FROM events WHERE tenant_id=? AND conversation_id=? AND event_id=?').get(tenantId, conversationId, eventId);
      if (!event) return null;
      if (event.body_hash !== bodyHash) throw new AppError(409, 'Message ID already used for different content');
      return vault.open(event.response_enc, `event:${tenantId}:${conversationId}:${eventId}`);
    },
    fingerprint(tenantId, conversationId, text) {
      return vault.fingerprint(text, `message:${tenantId}:${conversationId}`);
    },
    saveEvent(tenantId, conversationId, eventId, bodyHash, response) {
      db.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run(tenantId, conversationId, eventId, bodyHash,
        vault.seal(response, `event:${tenantId}:${conversationId}:${eventId}`));
    },
    createOrderRequest(tenantId, conversationId, action) {
      const p = api.getProduct(tenantId, action.sku), tenant = api.tenant(tenantId);
      const quantity = action.quantity;
      if (!p || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20 || p.stock < quantity) throw new AppError(409, 'Product no longer available');
      if (p.price_minor !== action.unit_price_minor || tenant.delivery_fee_minor !== action.delivery_fee_minor) throw new AppError(409, 'Quote changed; review your order again');
      const customer = action.customer;
      cleanText(customer?.name, 'customer name', 2, 100);
      cleanText(customer?.address, 'delivery address', 8, 500);
      if (typeof customer?.phone !== 'string' || !/^(?:\+?88)?01[3-9]\d{8}$/.test(customer.phone)) throw new AppError(400, 'Invalid phone');
      const id = randomUUID(), total = p.price_minor * quantity + tenant.delivery_fee_minor;
      db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, tenantId, conversationId, p.sku, p.name, p.variant,
        quantity, p.price_minor, tenant.delivery_fee_minor, total,
        vault.seal(customer, `order:${tenantId}:${id}`), 'pending_seller_confirmation', at());
      api.audit(tenantId, 'order_requested', id);
      return api.getOrder(tenantId, id);
    },
    getOrder(tenantId, id) {
      const result = order(db.prepare('SELECT * FROM orders WHERE tenant_id=? AND id=?').get(tenantId, id));
      if (!result) throw new AppError(404, 'Order not found');
      return result;
    },
    listOrders(tenantId) { return db.prepare('SELECT * FROM orders WHERE tenant_id=? ORDER BY created_at DESC LIMIT 200').all(tenantId).map(order); },
    customerOrders(tenantId, conversationId) {
      return db.prepare('SELECT id,status,sku,quantity,total_minor FROM orders WHERE tenant_id=? AND conversation_id=? ORDER BY created_at DESC LIMIT 10').all(tenantId, conversationId);
    },
    decideOrder(tenantId, id, decision) {
      return api.transaction(() => {
        const current = api.getOrder(tenantId, id), target = decision === 'confirm' ? 'confirmed' : 'rejected';
        if (current.status === target) return current;
        if (current.status !== 'pending_seller_confirmation') throw new AppError(409, 'Order already decided');
        if (target === 'confirmed') {
          const changed = db.prepare('UPDATE products SET stock=stock-? WHERE tenant_id=? AND sku=? AND stock>=?')
            .run(current.quantity, tenantId, current.sku, current.quantity).changes;
          if (!changed) throw new AppError(409, 'Insufficient stock; request is still pending');
        }
        db.prepare('UPDATE orders SET status=? WHERE tenant_id=? AND id=?').run(target, tenantId, id);
        api.audit(tenantId, `order_${target}`, id);
        return api.getOrder(tenantId, id);
      });
    },
    enqueueMessenger(tenantId, events) {
      return api.transaction(() => {
        for (const event of events) {
          const id = randomUUID();
          db.prepare('INSERT OR IGNORE INTO inbox(id,tenant_id,provider_event_id,event_enc,created_at) VALUES(?,?,?,?,?)')
            .run(id, tenantId, event.provider_event_id, vault.seal(event, `inbox:${tenantId}:${id}`), at());
        }
      });
    },
    nextInbox(tenantId) {
      const row = db.prepare("SELECT * FROM inbox WHERE tenant_id=? AND status='pending' ORDER BY rowid LIMIT 1").get(tenantId);
      return row ? { ...row, event: vault.open(row.event_enc, `inbox:${tenantId}:${row.id}`) } : null;
    },
    listInbox(tenantId) {
      return db.prepare('SELECT id,status,created_at,event_enc FROM inbox WHERE tenant_id=? ORDER BY rowid DESC LIMIT 200')
        .all(tenantId).map(row => ({ id: row.id, status: row.status, created_at: row.created_at,
          event: vault.open(row.event_enc, `inbox:${tenantId}:${row.id}`) }));
    },
    finishInbox(id, status = 'done') { db.prepare('UPDATE inbox SET status=? WHERE id=?').run(status, id); },
    messengerConversation(tenantId, event) {
      const senderHash = hash(event.sender_id);
      let link = db.prepare('SELECT * FROM messenger_links WHERE tenant_id=? AND page_id=? AND sender_hash=?')
        .get(tenantId, event.page_id, senderHash);
      if (link && event.timestamp < link.last_inbound) {
        throw new AppError(409, 'Out-of-order message requires seller review');
      }
      if (!link) {
        const c = api.createConversation(tenantId);
        // No customer bearer token is exposed for a provider-authenticated conversation.
        db.prepare('UPDATE conversations SET token_hash=NULL WHERE tenant_id=? AND id=?').run(tenantId, c.conversation_id);
        const context = `sender:${tenantId}:${c.conversation_id}`;
        db.prepare('INSERT INTO messenger_links VALUES(?,?,?,?,?,?)').run(tenantId, event.page_id, senderHash,
          vault.seal(event.sender_id, context), c.conversation_id, event.timestamp);
        link = { conversation_id: c.conversation_id };
      } else {
        db.prepare('UPDATE messenger_links SET last_inbound=MAX(last_inbound,?) WHERE tenant_id=? AND page_id=? AND sender_hash=?')
          .run(event.timestamp, tenantId, event.page_id, senderHash);
      }
      return link.conversation_id;
    },
    addOutbox(tenantId, conversationId, inboxId, payload, status = 'preview') {
      const id = randomUUID();
      db.prepare('INSERT OR IGNORE INTO outbox VALUES(?,?,?,?,?,?,?)').run(id, tenantId, conversationId, inboxId,
        vault.seal(payload, `outbox:${tenantId}:${id}`), status, at());
    },
    listOutbox(tenantId) {
      return db.prepare('SELECT * FROM outbox WHERE tenant_id=? ORDER BY rowid DESC LIMIT 100').all(tenantId)
        .map(row => ({ id: row.id, conversation_id: row.conversation_id, status: row.status, created_at: row.created_at,
          ...vault.open(row.payload_enc, `outbox:${tenantId}:${row.id}`) }));
    },
    nextOutbox(tenantId) {
      const row = db.prepare("SELECT * FROM outbox WHERE tenant_id=? AND status='pending' ORDER BY rowid LIMIT 1").get(tenantId);
      return row ? { ...row, payload: vault.open(row.payload_enc, `outbox:${tenantId}:${row.id}`) } : null;
    },
    outboxStatus(id, status) { db.prepare('UPDATE outbox SET status=? WHERE id=?').run(status, id); },

    // ---- Subscriptions, AI quota and manual (bKash/Nagad TrxID) payments ----
    subscription(tenantId) {
      if (!api.tenant(tenantId)) throw new AppError(404, 'Seller not found');
      db.prepare("INSERT OR IGNORE INTO subscriptions VALUES(?,'free',NULL,'active',NULL,?,0,?)").run(tenantId, usageMonth(), at());
      const row = db.prepare('SELECT * FROM subscriptions WHERE tenant_id=?').get(tenantId);
      const paidActive = row.plan !== 'free' && row.expires_at > Date.now();
      const effective = paidActive ? row.plan : 'free';
      const used = row.ai_month === usageMonth() ? row.ai_used : 0;
      const limit = PLANS[effective].ai_replies;
      return { plan: row.plan, effective_plan: effective, expires_at: paidActive ? row.expires_at : null,
        expired: row.plan !== 'free' && !paidActive, status: row.status, suspended_reason: row.suspended_reason,
        ai_month: usageMonth(), ai_used: used, ai_limit: limit, ai_remaining: Math.max(0, limit - used) };
    },
    isSuspended(tenantId) {
      return db.prepare("SELECT 1 FROM subscriptions WHERE tenant_id=? AND status='suspended'").get(tenantId) !== undefined;
    },
    /** Counts one Claude-written reply against this month's quota. Returns false when the quota is used up. */
    recordAiReply(tenantId) {
      const current = api.subscription(tenantId);
      if (current.ai_remaining < 1) return false;
      db.prepare('UPDATE subscriptions SET ai_month=?, ai_used=?, updated_at=? WHERE tenant_id=?')
        .run(current.ai_month, current.ai_used + 1, at(), tenantId);
      return true;
    },
    requestPayment(tenantId, input) {
      if (!input || typeof input !== 'object') throw new AppError(400, 'Invalid payment request');
      const plan = String(input.plan ?? ''), method = String(input.method ?? '').toLowerCase();
      if (!PAID_PLANS.includes(plan)) throw new AppError(400, 'Choose the Basic or Pro plan');
      if (!PAYMENT_METHODS.includes(method)) throw new AppError(400, 'Choose bKash or Nagad');
      const trxId = String(input.trx_id ?? '').trim().toUpperCase();
      if (!/^[A-Z0-9]{8,12}$/.test(trxId)) throw new AppError(400, 'Transaction ID must be 8–12 letters or digits');
      let sender = String(input.sender ?? '').replace(/[\s-]/g, '');
      if (sender.startsWith('+880')) sender = '0' + sender.slice(4);
      if (!/^01[3-9]\d{8}$/.test(sender)) throw new AppError(400, 'Enter the Bangladesh mobile number you paid from');
      return api.transaction(() => {
        api.subscription(tenantId);
        if (api.isSuspended(tenantId)) throw new AppError(403, 'Account suspended');
        if (db.prepare("SELECT 1 FROM payments WHERE tenant_id=? AND status='pending'").get(tenantId)) {
          throw new AppError(409, 'You already have a payment waiting for verification');
        }
        if (db.prepare('SELECT 1 FROM payments WHERE method=? AND trx_id=?').get(method, trxId)) {
          throw new AppError(409, 'This transaction ID has already been submitted');
        }
        const id = randomUUID();
        db.prepare("INSERT INTO payments VALUES(?,?,?,?,?,?,?,'pending',NULL,?,NULL)")
          .run(id, tenantId, plan, PLANS[plan].price_minor, method, trxId, vault.seal(sender, `payment:${tenantId}:${id}`), at());
        api.audit(tenantId, 'payment_submitted', id);
        return api.payment(id);
      });
    },
    payment(id) {
      const row = db.prepare('SELECT * FROM payments WHERE id=?').get(id);
      if (!row) throw new AppError(404, 'Payment not found');
      const { sender_enc, ...rest } = row;
      return { ...rest, sender: vault.open(sender_enc, `payment:${row.tenant_id}:${row.id}`) };
    },
    listPayments({ tenantId = null, status = null } = {}) {
      if (status && !['pending', 'approved', 'rejected'].includes(status)) throw new AppError(400, 'Invalid status');
      const rows = db.prepare(`SELECT id FROM payments WHERE (?1 IS NULL OR tenant_id=?1) AND (?2 IS NULL OR status=?2)
        ORDER BY created_at DESC LIMIT 200`).all(tenantId, status);
      return rows.map(row => api.payment(row.id));
    },
    decidePayment(id, decision, reason = null) {
      if (!['approve', 'reject'].includes(decision)) throw new AppError(400, 'Invalid decision');
      const note = decision === 'reject' ? cleanText(reason, 'reason', 3, 200) : null;
      return api.transaction(() => {
        const current = api.payment(id);
        if (current.status !== 'pending') throw new AppError(409, 'Payment already decided');
        if (decision === 'approve') {
          const sub = api.subscription(current.tenant_id);
          const start = sub.effective_plan === current.plan && sub.expires_at ? sub.expires_at : Date.now();
          db.prepare('UPDATE subscriptions SET plan=?, expires_at=?, updated_at=? WHERE tenant_id=?')
            .run(current.plan, start + PLAN_DAYS * DAY_MS, at(), current.tenant_id);
        }
        db.prepare('UPDATE payments SET status=?, reason=?, decided_at=? WHERE id=?')
          .run(decision === 'approve' ? 'approved' : 'rejected', note, at(), id);
        api.audit(current.tenant_id, `payment_${decision === 'approve' ? 'approved' : 'rejected'}`, id);
        return api.payment(id);
      });
    },
    /** Admin: set a plan for a number of days (free ignores days). */
    setPlan(tenantId, plan, days = PLAN_DAYS) {
      if (!PLANS[plan]) throw new AppError(400, 'Invalid plan');
      if (plan !== 'free' && (!Number.isSafeInteger(days) || days < 1 || days > 366)) throw new AppError(400, 'Days must be 1–366');
      api.subscription(tenantId);
      db.prepare('UPDATE subscriptions SET plan=?, expires_at=?, updated_at=? WHERE tenant_id=?')
        .run(plan, plan === 'free' ? null : Date.now() + days * DAY_MS, at(), tenantId);
      api.audit(tenantId, `plan_set_${plan}`, tenantId);
      return api.subscription(tenantId);
    },
    setSuspended(tenantId, suspended, reason = null) {
      const note = suspended ? cleanText(reason, 'reason', 3, 200) : null;
      api.subscription(tenantId);
      db.prepare('UPDATE subscriptions SET status=?, suspended_reason=?, updated_at=? WHERE tenant_id=?')
        .run(suspended ? 'suspended' : 'active', note, at(), tenantId);
      api.audit(tenantId, suspended ? 'seller_suspended' : 'seller_reactivated', tenantId);
      return api.subscription(tenantId);
    },
    sellerStats(tenantId) {
      const count = sql => db.prepare(sql).get(tenantId).n;
      return {
        products: count('SELECT COUNT(*) n FROM products WHERE tenant_id=?'),
        orders: count('SELECT COUNT(*) n FROM orders WHERE tenant_id=?'),
        conversations: count('SELECT COUNT(*) n FROM conversations WHERE tenant_id=?'),
      };
    },
    close() { db.close(); },
  };
  return api;
}
