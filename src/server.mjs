import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { randomBytes, randomInt } from 'node:crypto';
import { resolve } from 'node:path';
import { createStore } from './store.mjs';
import { databaseConfig, messengerConfig } from './config.mjs';
import { AppError, cleanText, createLimiter, hash, objectKeys, parseJson, readBody } from './security.mjs';
import { advanceConversation, DEFAULT_REPLIES, isAvailable, needsAi } from './engine.mjs';
import { composeReply, DEFAULT_MODEL } from './intent.mjs';
import { runModerator } from './agent.mjs';
import { parseProductCsv } from './csv.mjs';
import { MAX_IMAGE_REQUEST_BYTES, parseImageDataUrl } from './images.mjs';
import { parseMessengerEntries, sendMessengerReply, verifyMessengerChallenge, verifyMessengerSignature } from './messenger.mjs';

/**
 * Builds the core bot API. `database` is { url } for Postgres/Supabase, { dataDir } for an
 * embedded PGlite folder, or {} (default) for a throwaway in-memory database.
 */
export async function createApp({ database = {}, dataKey, rateLimit = 120, aiEnabled = false,
  modelKey = '', model = '', aiClient = null, messenger = null, quietErrors = false, messengerFetch } = {}) {
  model = model || DEFAULT_MODEL;
  const aiReady = Boolean(aiEnabled && (modelKey || aiClient));
  const store = await createStore(database, dataKey);
  const limit = createLimiter(rateLimit), ipLimit = createLimiter(Math.max(240, rateLimit * 2));
  const aiLimit = createLimiter(20), conversationLimit = createLimiter(40);
  const locks = new Map();
  let activeAi = 0, draining = false, stopped = false, closed = null;
  // The webhook needs the platform's Meta app secret and verify token. Sellers connect their own Pages
  // (stored per seller); an older single Page set in MESSENGER_PAGE_ID / MESSENGER_TENANT_ID still works.
  const messengerEnabled = Boolean(messenger?.appSecret && messenger?.verifyToken);
  const legacyPage = messengerEnabled && (messenger.pageId || messenger.tenantId)
    ? { pageId: messenger.pageId, tenantId: messenger.tenantId, token: messenger.pageToken } : null;
  const liveMessenger = messengerEnabled && messenger.mode === 'live';
  if (messengerEnabled && (messenger.appSecret.length < 16 || messenger.verifyToken.length < 24 ||
      (legacyPage && (!/^\d{1,64}$/.test(legacyPage.pageId || '') || !(await store.tenant(legacyPage.tenantId)))))) {
    await store.close(); throw new Error('Invalid Messenger configuration; check seller, Page, and secrets.');
  }
  if (liveMessenger && (!/^v\d{1,3}\.\d{1,2}$/.test(messenger.graphVersion || '') || (legacyPage && !legacyPage.token))) {
    await store.close(); throw new Error('Live Messenger requires an explicit supported Graph API version (and a Page token for MESSENGER_PAGE_ID).');
  }
  /** Which seller a Page belongs to, and its token. Connected Pages first, then the older single-Page setting. */
  async function pageOwner(pageId) {
    const page = await store.messengerPageById(pageId);
    if (page) return { tenantId: page.tenant_id, token: page.token };
    if (legacyPage && legacyPage.pageId === pageId) return { tenantId: legacyPage.tenantId, token: legacyPage.token };
    return null;
  }
  function send(res, status, body, plain = false) {
    res.writeHead(status, {
      'Content-Type': plain ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer', ...(status === 429 ? { 'Retry-After': '60' } : {}),
    });
    res.end(plain ? body : JSON.stringify(body));
  }
  function sendImage(res, image) {
    if (!image) throw new AppError(404, 'No image for this product');
    res.writeHead(200, {
      'Content-Type': image.mime, 'Content-Length': image.data.length, 'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
    });
    res.end(image.data);
  }
  function bearer(req) {
    const found = /^Bearer (gup_[sc]_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
    if (!found) throw new AppError(401, 'Authentication required');
    return found[1];
  }
  async function seller(req) {
    const value = await store.authenticateSeller(bearer(req));
    if (!value) throw new AppError(401, 'Invalid seller credential');
    if (await store.isSuspended(value.id)) throw new AppError(403, 'Seller account suspended');
    limit(`seller:${value.id}`);
    return value;
  }
  async function customer(req) {
    const token = bearer(req);
    const value = await store.authenticateConversation(token);
    if (!value) throw new AppError(401, 'Invalid or expired conversation credential');
    if (await store.isSuspended(value.tenant_id)) throw new AppError(403, 'This shop is temporarily unavailable');
    limit(`customer:${value.id}`);
    return { ...value, async reauthorize() {
      const current = await store.authenticateConversation(token);
      if (!current || current.id !== value.id || current.tenant_id !== value.tenant_id) {
        throw new AppError(401, 'Invalid or expired conversation credential');
      }
    } };
  }
  async function json(req, fields) { return objectKeys(parseJson(await readBody(req)), fields); }
  async function serial(conversationId, fn) {
    const previous = locks.get(conversationId) || { task: Promise.resolve(), count: 0 };
    if (previous.count >= 20 || locks.size > 1000) throw new AppError(429, 'Conversation is busy; try later');
    const current = { task: null, count: previous.count + 1 };
    current.task = previous.task.catch(() => {}).then(fn);
    locks.set(conversationId, current);
    try { return await current.task; }
    finally { if (locks.get(conversationId) === current) locks.delete(conversationId); }
  }
  /** AI providers: the admin's list (keys stored encrypted), else the older env Claude setting. */
  async function aiProviders() {
    const stored = await store.aiProvidersForUse();
    if (stored.length) return stored;
    return aiReady ? [{ provider: 'anthropic', apiKey: modelKey, model, client: aiClient ?? undefined }] : [];
  }
  const aiLog = reason => { if (!quietErrors) console.warn(`[ai] ${reason}`); };

  async function processTurn(tenantId, conversationId, messageId, text, reauthorize = async () => {}) {
    return serial(conversationId, async () => {
      await reauthorize();
      const bodyHash = store.fingerprint(tenantId, conversationId, text);
      const cached = await store.cachedEvent(tenantId, conversationId, messageId, bodyHash);
      if (cached) return cached;
      conversationLimit(`${tenantId}:${conversationId}`);
      const initial = await store.conversation(tenantId, conversationId);
      const rules = await store.botRules(tenantId);
      let intent = null, moderated = null, moderatorTried = false;
      // AI moderator: talks with the customer and takes orders through checked tools (src/agent.mjs).
      // Commands (/buy, /confirm ...), the step-by-step checkout and seller handoff stay rule-based.
      const providers = await aiProviders();
      const settings = await store.botSettings(tenantId);
      // The seller turned automatic replies off: messages are kept for the seller, nothing is answered.
      const paused = !settings.bot_enabled;
      if (!paused && providers.length && settings.ai_moderator && (initial.state?.stage || 'browse') === 'browse' && !String(text).trim().startsWith('/') &&
          activeAi < 5 && (await store.subscription(tenantId)).ai_remaining > 0) {
        moderatorTried = true;
        try {
          aiLimit(tenantId);
          activeAi++;
          try {
            moderated = await runModerator({ text, state: initial.state, products: await store.listProducts(tenantId),
              tenant: await store.tenant(tenantId), orders: await store.customerOrders(tenantId, conversationId),
              replies: await store.botReplies(tenantId), rules, history: (await store.messages(tenantId, conversationId)).slice(-20),
              instructions: settings.instructions, providers, offers: await store.listOffers(tenantId), log: aiLog });
          } finally { activeAi--; }
          if (moderated && !(await store.recordAiReply(tenantId))) moderated = null;
        } catch { moderated = null; }
      }
      // Older single-answer AI for product questions, when the moderator is off.
      // Each plan has a monthly AI-reply quota; when it is used up, catalogue rules answer instead.
      if (!paused && !moderatorTried && aiReady && needsAi(text, initial.state, rules, await store.listProducts(tenantId)) && activeAi < 5 && (await store.subscription(tenantId)).ai_remaining > 0) {
        try {
          aiLimit(tenantId);
          activeAi++;
          try {
            intent = await composeReply(text, await store.listProducts(tenantId), {
              enabled: true, apiKey: modelKey, model, client: aiClient ?? undefined,
            });
          } finally { activeAi--; }
          if (intent && !(await store.recordAiReply(tenantId))) intent = null;
        } catch { /* Catalogue/command flow remains available if AI is unavailable or capped. */ }
      }
      return store.transaction(async () => {
        await store.db.lock(`conversation:${conversationId}`);
        await reauthorize();
        const again = await store.cachedEvent(tenantId, conversationId, messageId, bodyHash);
        if (again) return again;
        const { state } = await store.conversation(tenantId, conversationId);
        const catalogue = await store.listProducts(tenantId);
        // The moderator's draft is used only if no other message changed the conversation meanwhile.
        const useModerator = moderated && JSON.stringify(state) === JSON.stringify(initial.state);
        let result = paused ? { reply: null, state }
          : useModerator ? { reply: moderated.reply, state: moderated.state, action: moderated.action }
          : advanceConversation({ text, state, products: catalogue,
            tenant: await store.tenant(tenantId), orders: await store.customerOrders(tenantId, conversationId), intent,
            replies: await store.botReplies(tenantId), rules: await store.botRules(tenantId), offers: await store.listOffers(tenantId) });
        // A summary approves only the very next message; any other turn in between clears it.
        if (!useModerator && result.state) delete result.state.summary_hash;
        let orderId;
        if (result.action) {
          if (result.action.type !== 'create_order') throw new Error('Unsupported bot action');
          try {
            orderId = (await store.createOrderRequest(tenantId, conversationId, result.action)).id;
          } catch (error) {
            // The database re-checks price and stock; if they changed, nothing is ordered.
            if (error?.status !== 409) throw error;
            result = { reply: result.state.language === 'bn'
              ? 'দুঃখিত, এইমাত্র দাম, অফার বা স্টক বদলেছে, তাই অর্ডারের অনুরোধ পাঠানো হয়নি। আবার পণ্যটি বলুন, আমি নতুন হিসাব দেখাব।'
              : 'Sorry, the price, offer or stock changed just now, so the order request was not sent. Tell me the product again and I will show the new total.',
            state: result.state };
          }
        }
        if (orderId) {
          const label = result.state.language === 'bn' ? 'অর্ডার রেফারেন্স' : 'Order reference';
          result.reply = `${result.reply || ''}\n${label}: ${orderId}`;
        }
        await store.saveState(tenantId, conversationId, result.state);
        await store.addMessage(tenantId, conversationId, 'customer', text);
        if (result.reply) await store.addMessage(tenantId, conversationId, 'bot', result.reply);
        // Products listed in this reply, so a chat UI can show their pictures (no stock counts).
        const shown = result.reply ? catalogue.filter(p => result.reply.includes(`${p.sku} | `)).slice(0, 5).map(p => ({
          sku: p.sku, name: p.name, variant: p.variant, price_minor: p.price_minor, in_stock: p.stock > 0 && isAvailable(p),
          has_image: p.has_image, image_version: p.image_version,
        })) : [];
        const response = { reply: result.reply, state: result.state.stage, handoff: result.state.stage === 'human', ...(paused ? { paused: true } : {}),
          ...(orderId ? { order_id: orderId } : {}), ...(shown.length ? { products: shown } : {}) };
        await store.saveEvent(tenantId, conversationId, messageId, bodyHash, response);
        return response;
      });
    });
  }

  /**
   * Test message: built exactly like a Facebook webhook body and sent through the same parser, inbox,
   * bot and outbox. Only the signature check is skipped (the seller is already authenticated), and the
   * reply is stored as 'test' so it is never sent to Facebook.
   */
  async function simulateMessenger(tenantId, body) {
    const text = cleanText(body.text, 'message');
    if (body.sender_id !== undefined && !/^9\d{14}$/.test(String(body.sender_id))) throw new AppError(400, 'Invalid test customer');
    const senderId = body.sender_id ? String(body.sender_id) : `9${String(randomInt(0, 1e14)).padStart(14, '0')}`;
    const pageId = (await store.messengerPage(tenantId))?.page_id || '100000000000001';
    const mid = `m_test_${randomBytes(12).toString('hex')}`;
    const raw = Buffer.from(JSON.stringify({ object: 'page', entry: [{ id: pageId, time: Date.now(), messaging: [{
      sender: { id: senderId }, recipient: { id: pageId }, timestamp: Date.now(), message: { mid, text },
    }] }] }));
    const events = parseMessengerEntries(raw).map(event => ({ ...event, test: true }));
    await store.enqueueMessenger(tenantId, events);
    let item = null;
    for (const end = Date.now() + 8000; Date.now() < end;) {
      await drainMessenger();
      item = (await store.listInbox(tenantId)).find(row => row.event.provider_event_id === mid);
      if (item && item.status !== 'pending') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const reply = item ? (await store.listOutbox(tenantId)).find(row => row.inbox_id === item.id) : null;
    return { sender_id: senderId, page_id: pageId, inbox_status: item?.status ?? 'pending', reply: reply?.text ?? null, reply_status: reply?.status ?? null };
  }

  // Single-process durable inbox/outbox for the course prototype. Production uses separate workers.
  async function drainMessenger() {
    // No messengerEnabled check: the inbox is filled only by a signed webhook or the seller's own test messages.
    if (draining || stopped) return;
    draining = true;
    try {
      let budget = 50;
      for (const tenantId of await store.pendingMessengerTenants()) {
        if (stopped || budget <= 0) break;
        budget = await drainTenant(tenantId, budget);
      }
    } finally { draining = false; }
  }
  async function drainTenant(tenantId, budget) {
    for (; budget > 0 && !stopped; budget--) {
      const item = await store.nextInbox(tenantId);
      if (!item) break;
      const event = item.event;
      if (event.timestamp > Date.now() + 300000 || Date.now() - event.timestamp > 86400000) {
        await store.finishInbox(item.id, 'stale'); continue;
      }
      if (await store.isSuspended(tenantId)) { await store.finishInbox(item.id, 'suspended'); continue; }
      try {
        const conversationId = await store.transaction(() => store.messengerConversation(tenantId, event));
        const response = await processTurn(tenantId, conversationId,
          `meta_${hash(`${event.page_id}:${event.provider_event_id}`)}`, event.text);
        await store.transaction(async () => {
          if (response.reply) await store.addOutbox(tenantId, conversationId, item.id, {
            page_id: event.page_id, recipient_id: event.sender_id, text: response.reply, inbound_timestamp: event.timestamp,
            ...(event.test ? { test: true } : {}),
          }, event.test ? 'test' : liveMessenger ? 'pending' : 'preview'); // test replies are never sent to Facebook
          await store.finishInbox(item.id);
        });
      } catch {
        // Durable failure visible for review. Never acknowledge an uncommitted order as confirmed.
        await store.finishInbox(item.id, 'needs_review');
        await store.audit(tenantId, 'messenger_inbound_needs_review', item.id);
      }
    }
    if (!liveMessenger) return budget;
    for (; budget > 0 && !stopped; budget--) {
      const item = await store.nextOutbox(tenantId);
      if (!item) break;
      // Conservative 24-hour subset of current policy; no message tags or ad exceptions.
      if (Date.now() - item.payload.inbound_timestamp > 86400000) {
        await store.outboxStatus(item.id, 'expired'); continue;
      }
      // Reply only through the Page the customer wrote to, and only while it is still this seller's Page.
      const pageId = item.payload.page_id || legacyPage?.pageId;
      const owner = pageId ? await pageOwner(pageId) : null;
      if (!owner || owner.tenantId !== tenantId || !owner.token) { await store.outboxStatus(item.id, 'disconnected'); continue; }
      await store.outboxStatus(item.id, 'sending');
      try {
        await sendMessengerReply({ pageId, pageToken: owner.token,
          graphVersion: messenger.graphVersion, recipientId: item.payload.recipient_id, text: item.payload.text,
          ...(messengerFetch ? { fetchImpl: messengerFetch } : {}) });
        await store.outboxStatus(item.id, 'sent');
      } catch {
        // A network timeout may occur after the platform accepted a message. Do not blindly retry.
        await store.outboxStatus(item.id, 'needs_review');
      }
    }
    return budget;
  }
  const worker = setInterval(() => { drainMessenger().catch(() => {}); }, 1000);
  worker.unref();

  const server = createServer(async (req, res) => {
    try {
      ipLimit(req.socket.remoteAddress || 'local');
      if (req.headers.origin) throw new AppError(403, 'Browser origins are not enabled for this local API');
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/webhooks/messenger') {
        if (!messengerEnabled) throw new AppError(503, 'Messenger is not configured');
        if (req.method === 'GET') {
          const challenge = verifyMessengerChallenge(url, messenger.verifyToken);
          if (challenge === null) throw new AppError(403, 'Verification failed');
          return send(res, 200, challenge, true);
        }
        if (req.method === 'POST') {
          const bytes = await readBody(req, 262144);
          if (!verifyMessengerSignature(bytes, req.headers['x-hub-signature-256'], messenger.appSecret)) throw new AppError(401, 'Invalid webhook signature');
          let events;
          try { events = parseMessengerEntries(bytes); }
          catch { throw new AppError(400, 'Invalid Messenger event'); }
          // Route each event by its Page. Pages no seller has connected (e.g. just disconnected) are ignored.
          const byTenant = new Map();
          for (const event of events) {
            const owner = await pageOwner(event.page_id);
            if (owner) byTenant.set(owner.tenantId, [...(byTenant.get(owner.tenantId) || []), event]);
          }
          for (const [tenantId, list] of byTenant) await store.enqueueMessenger(tenantId, list);
          send(res, 200, { accepted: true });
          setImmediate(() => { drainMessenger().catch(() => {}); });
          return;
        }
      }
      // Prevent DNS rebinding; only the signed webhook route may use a public host via a proxy.
      const requestHost = String(req.headers.host || '').toLowerCase();
      if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(requestHost)) throw new AppError(403, 'Local API only');
      if (req.method === 'GET' && url.pathname === '/health') {
        const providers = await aiProviders();
        return send(res, 200, {
        status: 'ok', database: store.db.kind, ai_enabled: providers.length > 0, ai_model: providers[0]?.model || null,
        ai_providers: providers.map(p => p.provider),
        messenger: messengerEnabled ? (liveMessenger ? 'live' : 'dry-run') : 'disabled',
        });
      }
      if (url.pathname === '/api/chat' && req.method === 'POST') {
        const c = await customer(req), body = await json(req, ['message_id', 'text']);
        if (typeof body.message_id !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(body.message_id)) throw new AppError(400, 'Invalid message_id');
        cleanText(body.text, 'message');
        return send(res, 200, await processTurn(c.tenant_id, c.id, body.message_id, body.text, c.reauthorize));
      }
      if (url.pathname === '/api/messages' && req.method === 'GET') {
        const c = await customer(req);
        return send(res, 200, { messages: await store.messages(c.tenant_id, c.id) });
      }
      const customerImage = /^\/api\/images\/([A-Z0-9_-]{1,40})$/.exec(url.pathname);
      if (customerImage && req.method === 'GET') {
        const c = await customer(req);
        return sendImage(res, await store.productImage(c.tenant_id, customerImage[1]));
      }
      if (url.pathname.startsWith('/api/')) {
        const owner = await seller(req);
        const imageRoute = /^\/api\/products\/([A-Z0-9_-]{1,40})\/image(\/delete)?$/.exec(url.pathname);
        if (imageRoute) {
          const [, sku, remove] = imageRoute;
          if (req.method === 'GET' && !remove) return sendImage(res, await store.productImage(owner.id, sku));
          if (req.method === 'POST' && remove) {
            await json(req, []);
            return send(res, 200, { product: await store.deleteProductImage(owner.id, sku) });
          }
          if (req.method === 'POST') {
            const body = objectKeys(parseJson(await readBody(req, MAX_IMAGE_REQUEST_BYTES)), ['image']);
            const { mime, bytes } = parseImageDataUrl(body.image);
            return send(res, 200, { product: await store.setProductImage(owner.id, sku, mime, bytes) });
          }
        }
        if (url.pathname === '/api/products/import' && req.method === 'POST') {
          const body = objectKeys(parseJson(await readBody(req, 262144)), ['csv']);
          const { products, errors, availability } = parseProductCsv(body.csv);
          // All-or-nothing: a file with any bad row changes nothing.
          if (errors.length) return send(res, 400, { error: 'CSV has invalid rows; nothing was imported', imported: 0, errors });
          await store.transaction(async () => {
            for (const item of products) {
              await store.upsertProduct(owner.id, item);
              if (Object.hasOwn(availability, item.sku)) await store.setProductAvailability(owner.id, item.sku, availability[item.sku]);
            }
          });
          return send(res, 200, { imported: products.length, errors: [] });
        }
        if (url.pathname === '/api/products') {
          if (req.method === 'GET') return send(res, 200, { products: await store.listProducts(owner.id) });
          if (req.method === 'POST') return send(res, 201, { product: await store.upsertProduct(owner.id,
            await json(req, ['sku', 'name', 'variant', 'price_minor', 'stock', 'keywords'])) });
        }
        const productAction = /^\/api\/products\/([A-Z0-9_-]{1,40})(\/availability)?$/.exec(url.pathname);
        if (productAction) {
          const [, sku, availability] = productAction;
          if (!availability && req.method === 'DELETE') return send(res, 200, await store.deleteProduct(owner.id, sku));
          if (availability && req.method === 'POST') {
            const body = await json(req, ['available']);
            return send(res, 200, { product: await store.setProductAvailability(owner.id, sku, body.available) });
          }
        }
        if (url.pathname === '/api/bot/replies') {
          if (req.method === 'GET') return send(res, 200, { defaults: DEFAULT_REPLIES, replies: await store.botReplies(owner.id) });
          if (req.method === 'POST') {
            const body = await json(req, ['key', 'en', 'bn']);
            const { key, ...texts } = body;
            return send(res, 200, { replies: await store.setBotReply(owner.id, key, texts, Object.keys(DEFAULT_REPLIES)) });
          }
        }
        if (url.pathname === '/api/bot/rules') {
          if (req.method === 'GET') return send(res, 200, { rules: await store.botRules(owner.id) });
          if (req.method === 'POST') return send(res, 200, { rule: await store.saveBotRule(owner.id, await json(req, ['id', 'keywords', 'reply'])) });
        }
        const ruleAction = /^\/api\/bot\/rules\/([a-f0-9-]{36})$/.exec(url.pathname);
        if (ruleAction && req.method === 'DELETE') return send(res, 200, await store.deleteBotRule(owner.id, ruleAction[1]));
        if (url.pathname === '/api/orders' && req.method === 'GET') return send(res, 200, { orders: await store.listOrders(owner.id) });
        if (url.pathname === '/api/conversations') {
          if (req.method === 'GET') return send(res, 200, { conversations: await store.listConversations(owner.id) });
          if (req.method === 'POST') {
            const body = await json(req, ['language']);
            return send(res, 201, await store.createConversation(owner.id, body.language ?? 'en'));
          }
        }
        if (url.pathname === '/api/messenger/simulate' && req.method === 'POST') return send(res, 200, await simulateMessenger(owner.id, await json(req, ['text', 'sender_id'])));
        if (url.pathname === '/api/messenger/outbox' && req.method === 'GET') return send(res, 200, { outbox: await store.listOutbox(owner.id) });
        if (url.pathname === '/api/messenger/inbox' && req.method === 'GET') return send(res, 200, { inbox: await store.listInbox(owner.id) });
        const decision = /^\/api\/orders\/([a-f0-9-]{36})\/(confirm|reject)$/.exec(url.pathname);
        if (decision && req.method === 'POST') {
          await json(req, []);
          return send(res, 200, { order: await store.decideOrder(owner.id, decision[1], decision[2]) });
        }
        const conversationAction = /^\/api\/conversations\/([a-f0-9-]{36})\/(messages|resume|reply|revoke|takeover)$/.exec(url.pathname);
        if (conversationAction) {
          const [, id, action] = conversationAction;
          await store.conversation(owner.id, id); // Authorization before any read or write.
          if (action === 'messages' && req.method === 'GET') return send(res, 200, { messages: await store.messages(owner.id, id) });
          if (action === 'resume' && req.method === 'POST') {
            await json(req, []);
            await serial(id, () => store.transaction(async () => {
              await store.db.lock(`conversation:${id}`);
              const current = await store.conversation(owner.id, id);
              await store.saveState(owner.id, id, { stage: 'browse', language: current.state.language });
              await store.addMessage(owner.id, id, 'seller', 'The automated bot has resumed. Any unfinished checkout has been cleared.');
              await store.audit(owner.id, 'bot_resumed', id);
            }));
            return send(res, 200, { status: 'resumed' });
          }
          if (action === 'takeover' && req.method === 'POST') {
            // The seller answers this chat themselves; the bot stays quiet here until "Resume bot".
            await json(req, []);
            await serial(id, () => store.transaction(async () => {
              await store.db.lock(`conversation:${id}`);
              const current = await store.conversation(owner.id, id);
              if (current.state.stage === 'human') return;
              await store.saveState(owner.id, id, { stage: 'human', language: current.state.language });
              await store.addMessage(owner.id, id, 'seller', 'The seller took over this chat. The automated bot is paused here.');
              await store.audit(owner.id, 'seller_took_over', id);
            }));
            return send(res, 200, { status: 'taken_over' });
          }
          if (action === 'revoke' && req.method === 'POST') {
            await json(req, []); await store.revokeConversation(owner.id, id);
            return send(res, 200, { status: 'revoked' });
          }
          if (action === 'reply' && req.method === 'POST') {
            const body = await json(req, ['text']);
            const message = cleanText(body.text, 'message');
            await serial(id, () => store.transaction(async () => {
              await store.db.lock(`conversation:${id}`);
              if ((await store.conversation(owner.id, id)).state.stage !== 'human') throw new AppError(409, 'Conversation is not in human handoff');
              await store.addMessage(owner.id, id, 'seller', message);
              await store.audit(owner.id, 'local_seller_reply', id);
            }));
            return send(res, 200, { status: 'recorded' });
          }
        }
      }
      throw new AppError(404, 'Route not found');
    } catch (error) {
      // Unexpected failures are logged (message only, no request data) for the hosting logs.
      if (!(error instanceof AppError) && !quietErrors) console.error(`Core API error on ${req.method} ${req.url?.split('?')[0]}: ${error?.message}`);
      if (!res.headersSent && !res.destroyed) send(res, error instanceof AppError ? error.status : 500, {
        error: error instanceof AppError ? error.message : 'Unable to process request',
      });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  server.maxRequestsPerSocket = 100;
  return {
    server, store,
    /** Processes queued Messenger events now (serverless hosts call this after responding). */
    drain: () => drainMessenger(),
    async close() {
      if (closed) return closed;
      closed = (async () => {
      stopped = true; clearInterval(worker);
      if (server.listening) {
        await new Promise(resolveClose => { server.close(resolveClose); server.closeIdleConnections(); });
      }
      while (draining) await new Promise(done => setTimeout(done, 20));
      await Promise.allSettled([...locks.values()].map(item => item.task));
      await store.close();
      })();
      return closed;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const host = process.env.HOST || '127.0.0.1';
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) || process.env.NODE_ENV === 'production') {
    console.error('This prototype must run on loopback in development mode. See docs/PROJECT_PLAN.md for production work.');
    process.exit(1);
  }
  process.umask(0o077);
  const app = await createApp({
    database: databaseConfig(), dataKey: process.env.DATA_KEY,
    aiEnabled: process.env.AI_ENABLED === 'true', modelKey: process.env.ANTHROPIC_API_KEY,
    model: process.env.ANTHROPIC_MODEL, messenger: messengerConfig(),
  });
  const port = Number(process.env.PORT || 3000);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid PORT');
  app.server.listen(port, host, () => console.log(`GrowUp AI local prototype: http://${host}:${port}\nUse npm run chat in a second terminal.`));
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, async () => { await app.close(); process.exit(0); });
}
