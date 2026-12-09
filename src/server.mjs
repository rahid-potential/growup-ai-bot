import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createStore } from './store.mjs';
import { AppError, cleanText, createLimiter, hash, objectKeys, parseJson, readBody } from './security.mjs';
import { advanceConversation, needsAi } from './engine.mjs';
import { composeReply, DEFAULT_MODEL } from './intent.mjs';
import { parseProductCsv } from './csv.mjs';
import { MAX_IMAGE_REQUEST_BYTES, parseImageDataUrl } from './images.mjs';
import { parseMessengerEvents, sendMessengerReply, verifyMessengerChallenge, verifyMessengerSignature } from './messenger.mjs';

export function createApp({ dbPath = ':memory:', dataKey, rateLimit = 120, aiEnabled = false,
  modelKey = '', model = '', aiClient = null, messenger = null } = {}) {
  model = model || DEFAULT_MODEL;
  const aiReady = Boolean(aiEnabled && (modelKey || aiClient));
  const store = createStore(dbPath, dataKey);
  const limit = createLimiter(rateLimit), ipLimit = createLimiter(Math.max(240, rateLimit * 2));
  const aiLimit = createLimiter(20), conversationLimit = createLimiter(40);
  const locks = new Map();
  let activeAi = 0, draining = false, stopped = false;
  const messengerEnabled = Boolean(messenger?.tenantId && messenger?.appSecret && messenger?.verifyToken && messenger?.pageId);
  const liveMessenger = messengerEnabled && messenger.mode === 'live';
  if (messengerEnabled && (!store.tenant(messenger.tenantId) ||
      !/^\d{1,64}$/.test(messenger.pageId) || messenger.appSecret.length < 16 || messenger.verifyToken.length < 24)) {
    store.close(); throw new Error('Invalid Messenger configuration; check seller, Page, and secrets.');
  }
  if (liveMessenger && (!messenger.pageToken || !/^v\d{1,3}\.\d{1,2}$/.test(messenger.graphVersion || ''))) {
    store.close(); throw new Error('Live Messenger requires a Page token and an explicit supported Graph API version.');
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
  function seller(req) {
    const value = store.authenticateSeller(bearer(req));
    if (!value) throw new AppError(401, 'Invalid seller credential');
    if (store.isSuspended(value.id)) throw new AppError(403, 'Seller account suspended');
    limit(`seller:${value.id}`);
    return value;
  }
  function customer(req) {
    const token = bearer(req);
    const value = store.authenticateConversation(token);
    if (!value) throw new AppError(401, 'Invalid or expired conversation credential');
    if (store.isSuspended(value.tenant_id)) throw new AppError(403, 'This shop is temporarily unavailable');
    limit(`customer:${value.id}`);
    return { ...value, reauthorize() {
      const current = store.authenticateConversation(token);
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
  async function processTurn(tenantId, conversationId, messageId, text, reauthorize = () => {}) {
    return serial(conversationId, async () => {
      reauthorize();
      const bodyHash = store.fingerprint(tenantId, conversationId, text);
      const cached = store.cachedEvent(tenantId, conversationId, messageId, bodyHash);
      if (cached) return cached;
      conversationLimit(`${tenantId}:${conversationId}`);
      const initial = store.conversation(tenantId, conversationId);
      let intent = null;
      // Claude is called only for free-text questions; commands, greetings and checkout stay local.
      // Each plan has a monthly AI-reply quota; when it is used up, catalogue rules answer instead.
      if (aiReady && needsAi(text, initial.state) && activeAi < 5 && store.subscription(tenantId).ai_remaining > 0) {
        try {
          aiLimit(tenantId);
          activeAi++;
          try {
            intent = await composeReply(text, store.listProducts(tenantId), {
              enabled: true, apiKey: modelKey, model, client: aiClient ?? undefined,
            });
          } finally { activeAi--; }
          if (intent && !store.recordAiReply(tenantId)) intent = null;
        } catch { /* Catalogue/command flow remains available if AI is unavailable or capped. */ }
      }
      return store.transaction(() => {
        reauthorize();
        const again = store.cachedEvent(tenantId, conversationId, messageId, bodyHash);
        if (again) return again;
        const { state } = store.conversation(tenantId, conversationId);
        const result = advanceConversation({ text, state, products: store.listProducts(tenantId),
          tenant: store.tenant(tenantId), orders: store.customerOrders(tenantId, conversationId), intent });
        let orderId;
        if (result.action) {
          if (result.action.type !== 'create_order') throw new Error('Unsupported bot action');
          orderId = store.createOrderRequest(tenantId, conversationId, result.action).id;
          const label = result.state.language === 'bn' ? 'অর্ডার রেফারেন্স' : 'Order reference';
          result.reply = `${result.reply || ''}\n${label}: ${orderId}`;
        }
        store.saveState(tenantId, conversationId, result.state);
        store.addMessage(tenantId, conversationId, 'customer', text);
        if (result.reply) store.addMessage(tenantId, conversationId, 'bot', result.reply);
        // Products listed in this reply, so a chat UI can show their pictures (no stock counts).
        const catalogue = store.listProducts(tenantId);
        const shown = result.reply ? catalogue.filter(p => result.reply.includes(`${p.sku} | `)).slice(0, 5).map(p => ({
          sku: p.sku, name: p.name, variant: p.variant, price_minor: p.price_minor, in_stock: p.stock > 0,
          has_image: p.has_image, image_version: p.image_version,
        })) : [];
        const response = { reply: result.reply, state: result.state.stage, handoff: result.state.stage === 'human',
          ...(orderId ? { order_id: orderId } : {}), ...(shown.length ? { products: shown } : {}) };
        store.saveEvent(tenantId, conversationId, messageId, bodyHash, response);
        return response;
      });
    });
  }

  // Single-process durable inbox/outbox for the course prototype. Production uses separate workers.
  async function drainMessenger() {
    if (!messengerEnabled || draining || stopped) return;
    draining = true;
    try {
      for (let i = 0; i < 50 && !stopped; i++) {
        const item = store.nextInbox(messenger.tenantId);
        if (!item) break;
        const event = item.event;
        if (event.timestamp > Date.now() + 300000 || Date.now() - event.timestamp > 86400000) {
          store.finishInbox(item.id, 'stale'); continue;
        }
        if (store.isSuspended(messenger.tenantId)) { store.finishInbox(item.id, 'suspended'); continue; }
        try {
          const conversationId = store.transaction(() => store.messengerConversation(messenger.tenantId, event));
          const response = await processTurn(messenger.tenantId, conversationId,
            `meta_${hash(`${event.page_id}:${event.provider_event_id}`)}`, event.text);
          store.transaction(() => {
            if (response.reply) store.addOutbox(messenger.tenantId, conversationId, item.id, {
              recipient_id: event.sender_id, text: response.reply, inbound_timestamp: event.timestamp,
            }, liveMessenger ? 'pending' : 'preview');
            store.finishInbox(item.id);
          });
        } catch {
          // Durable failure visible for review. Never acknowledge an uncommitted order as confirmed.
          store.finishInbox(item.id, 'needs_review');
          store.audit(messenger.tenantId, 'messenger_inbound_needs_review', item.id);
        }
      }
      if (liveMessenger) {
        for (let i = 0; i < 50 && !stopped; i++) {
          const item = store.nextOutbox(messenger.tenantId);
          if (!item) break;
          // Conservative 24-hour subset of current policy; no message tags or ad exceptions.
          if (Date.now() - item.payload.inbound_timestamp > 86400000) {
            store.outboxStatus(item.id, 'expired'); continue;
          }
          store.outboxStatus(item.id, 'sending');
          try {
            await sendMessengerReply({ pageId: messenger.pageId, pageToken: messenger.pageToken,
              graphVersion: messenger.graphVersion, recipientId: item.payload.recipient_id, text: item.payload.text });
            store.outboxStatus(item.id, 'sent');
          } catch {
            // A network timeout may occur after the platform accepted a message. Do not blindly retry.
            store.outboxStatus(item.id, 'needs_review');
          }
        }
      }
    } finally { draining = false; }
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
          try { events = parseMessengerEvents(bytes, { pageId: messenger.pageId }); }
          catch { throw new AppError(400, 'Invalid Messenger event'); }
          store.enqueueMessenger(messenger.tenantId, events);
          send(res, 200, { accepted: true });
          setImmediate(() => { drainMessenger().catch(() => {}); });
          return;
        }
      }
      // Prevent DNS rebinding; only the signed webhook route may use a public host via a proxy.
      const requestHost = String(req.headers.host || '').toLowerCase();
      if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(requestHost)) throw new AppError(403, 'Local API only');
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, {
        status: 'ok', mode: 'local-prototype', ai_enabled: aiReady, ai_model: aiReady ? model : null,
        messenger: messengerEnabled ? (liveMessenger ? 'live' : 'dry-run') : 'disabled',
      });
      if (url.pathname === '/api/chat' && req.method === 'POST') {
        const c = customer(req), body = await json(req, ['message_id', 'text']);
        if (typeof body.message_id !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(body.message_id)) throw new AppError(400, 'Invalid message_id');
        cleanText(body.text, 'message');
        return send(res, 200, await processTurn(c.tenant_id, c.id, body.message_id, body.text, c.reauthorize));
      }
      if (url.pathname === '/api/messages' && req.method === 'GET') {
        const c = customer(req);
        return send(res, 200, { messages: store.messages(c.tenant_id, c.id) });
      }
      const customerImage = /^\/api\/images\/([A-Z0-9_-]{1,40})$/.exec(url.pathname);
      if (customerImage && req.method === 'GET') {
        const c = customer(req);
        return sendImage(res, store.productImage(c.tenant_id, customerImage[1]));
      }
      if (url.pathname.startsWith('/api/')) {
        const owner = seller(req);
        const imageRoute = /^\/api\/products\/([A-Z0-9_-]{1,40})\/image(\/delete)?$/.exec(url.pathname);
        if (imageRoute) {
          const [, sku, remove] = imageRoute;
          if (req.method === 'GET' && !remove) return sendImage(res, store.productImage(owner.id, sku));
          if (req.method === 'POST' && remove) {
            await json(req, []);
            return send(res, 200, { product: store.deleteProductImage(owner.id, sku) });
          }
          if (req.method === 'POST') {
            const body = objectKeys(parseJson(await readBody(req, MAX_IMAGE_REQUEST_BYTES)), ['image']);
            const { mime, bytes } = parseImageDataUrl(body.image);
            return send(res, 200, { product: store.setProductImage(owner.id, sku, mime, bytes) });
          }
        }
        if (url.pathname === '/api/products/import' && req.method === 'POST') {
          const body = objectKeys(parseJson(await readBody(req, 262144)), ['csv']);
          const { products, errors } = parseProductCsv(body.csv);
          // All-or-nothing: a file with any bad row changes nothing.
          if (errors.length) return send(res, 400, { error: 'CSV has invalid rows; nothing was imported', imported: 0, errors });
          store.transaction(() => { for (const item of products) store.upsertProduct(owner.id, item); });
          return send(res, 200, { imported: products.length, errors: [] });
        }
        if (url.pathname === '/api/products') {
          if (req.method === 'GET') return send(res, 200, { products: store.listProducts(owner.id) });
          if (req.method === 'POST') return send(res, 201, { product: store.upsertProduct(owner.id,
            await json(req, ['sku', 'name', 'variant', 'price_minor', 'stock', 'keywords'])) });
        }
        if (url.pathname === '/api/orders' && req.method === 'GET') return send(res, 200, { orders: store.listOrders(owner.id) });
        if (url.pathname === '/api/conversations') {
          if (req.method === 'GET') return send(res, 200, { conversations: store.listConversations(owner.id) });
          if (req.method === 'POST') {
            const body = await json(req, ['language']);
            return send(res, 201, store.createConversation(owner.id, body.language ?? 'en'));
          }
        }
        if (url.pathname === '/api/messenger/outbox' && req.method === 'GET') return send(res, 200, { outbox: store.listOutbox(owner.id) });
        if (url.pathname === '/api/messenger/inbox' && req.method === 'GET') return send(res, 200, { inbox: store.listInbox(owner.id) });
        const decision = /^\/api\/orders\/([a-f0-9-]{36})\/(confirm|reject)$/.exec(url.pathname);
        if (decision && req.method === 'POST') {
          await json(req, []);
          return send(res, 200, { order: store.decideOrder(owner.id, decision[1], decision[2]) });
        }
        const conversationAction = /^\/api\/conversations\/([a-f0-9-]{36})\/(messages|resume|reply|revoke)$/.exec(url.pathname);
        if (conversationAction) {
          const [, id, action] = conversationAction;
          store.conversation(owner.id, id); // Authorization before any read or write.
          if (action === 'messages' && req.method === 'GET') return send(res, 200, { messages: store.messages(owner.id, id) });
          if (action === 'resume' && req.method === 'POST') {
            await json(req, []);
            await serial(id, () => store.transaction(() => {
              const current = store.conversation(owner.id, id);
              store.saveState(owner.id, id, { stage: 'browse', language: current.state.language });
              store.addMessage(owner.id, id, 'seller', 'The automated bot has resumed. Any unfinished checkout has been cleared.');
              store.audit(owner.id, 'bot_resumed', id);
            }));
            return send(res, 200, { status: 'resumed' });
          }
          if (action === 'revoke' && req.method === 'POST') {
            await json(req, []); store.revokeConversation(owner.id, id);
            return send(res, 200, { status: 'revoked' });
          }
          if (action === 'reply' && req.method === 'POST') {
            const body = await json(req, ['text']);
            const message = cleanText(body.text, 'message');
            await serial(id, () => store.transaction(() => {
              if (store.conversation(owner.id, id).state.stage !== 'human') throw new AppError(409, 'Conversation is not in human handoff');
              store.addMessage(owner.id, id, 'seller', message);
              store.audit(owner.id, 'local_seller_reply', id);
            }));
            return send(res, 200, { status: 'recorded' });
          }
        }
      }
      throw new AppError(404, 'Route not found');
    } catch (error) {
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
    async close() {
      stopped = true; clearInterval(worker);
      if (server.listening) {
        await new Promise(resolveClose => { server.close(resolveClose); server.closeIdleConnections(); });
      }
      while (draining) await new Promise(done => setTimeout(done, 20));
      await Promise.allSettled([...locks.values()].map(item => item.task));
      store.close();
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
  const app = createApp({
    dbPath: process.env.DB_PATH || './data/growup.sqlite', dataKey: process.env.DATA_KEY,
    aiEnabled: process.env.AI_ENABLED === 'true', modelKey: process.env.ANTHROPIC_API_KEY,
    model: process.env.ANTHROPIC_MODEL,
    messenger: {
      tenantId: process.env.MESSENGER_TENANT_ID, appSecret: process.env.MESSENGER_APP_SECRET,
      verifyToken: process.env.MESSENGER_VERIFY_TOKEN, pageId: process.env.MESSENGER_PAGE_ID,
      pageToken: process.env.MESSENGER_PAGE_TOKEN, graphVersion: process.env.MESSENGER_GRAPH_VERSION,
      mode: process.env.MESSENGER_MODE || 'dry-run',
    },
  });
  const port = Number(process.env.PORT || 3000);
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid PORT');
  app.server.listen(port, host, () => console.log(`GrowUp AI local prototype: http://${host}:${port}\nUse npm run chat in a second terminal.`));
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, async () => { await app.close(); process.exit(0); });
}
