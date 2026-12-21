import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const MAX_BODY_BYTES = 256 * 1024;
const MAX_EVENTS = 50;
const MAX_TEXT_LENGTH = 2000;
const SEND_TIMEOUT_MS = 8000;
const NUMERIC_ID = /^[0-9]{1,64}$/;
const EVENT_ID = /^[\x21-\x7e]{1,256}$/;
const GRAPH_VERSION = /^v[1-9][0-9]{0,2}\.[0-9]{1,2}$/;

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isNumericId = value => typeof value === 'string' && NUMERIC_ID.test(value);
const isEventId = value => typeof value === 'string' && EVENT_ID.test(value);
const isText = value => typeof value === 'string' && value.length > 0 &&
  value.length <= MAX_TEXT_LENGTH && value.trim().length > 0 &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);

// Hash before comparing so a wrong token length never reaches timingSafeEqual.
function equalSecret(left, right) {
  return timingSafeEqual(
    createHash('sha256').update(left, 'utf8').digest(),
    createHash('sha256').update(right, 'utf8').digest(),
  );
}

/** Authenticate the exact raw HTTP bytes. This does not prevent event replay. */
export function verifyMessengerSignature(rawBody, signature, appSecret) {
  if (!Buffer.isBuffer(rawBody) || typeof signature !== 'string' ||
      !/^sha256=[0-9a-fA-F]{64}$/.test(signature) ||
      typeof appSecret !== 'string' || appSecret.length < 1 || appSecret.length > 1024) {
    return false;
  }
  const received = Buffer.from(signature.slice(7), 'hex');
  const expected = createHmac('sha256', appSecret).update(rawBody).digest();
  return timingSafeEqual(received, expected);
}

/** Return the verified challenge verbatim, or null. Do not log URL query tokens. */
export function verifyMessengerChallenge(url, verifyToken) {
  if (!(url instanceof URL) || typeof verifyToken !== 'string' ||
      verifyToken.length < 1 || verifyToken.length > 256) return null;
  const params = url.searchParams;
  if (['hub.mode', 'hub.verify_token', 'hub.challenge'].some(key => params.getAll(key).length !== 1)) {
    return null;
  }
  const token = params.get('hub.verify_token');
  const challenge = params.get('hub.challenge');
  if (params.get('hub.mode') !== 'subscribe' || token.length < 1 || token.length > 256 ||
      !/^[\x21-\x7e]{1,200}$/.test(challenge) || !equalSecret(token, verifyToken)) return null;
  return challenge;
}

/**
 * Normalize text events for ONE configured Page. Caller must verify the raw-body
 * signature first. Destination mapping and event deduplication belong to storage.
 * Reject the whole payload on malformed or misrouted input: never process a prefix.
 */
export function parseMessengerEvents(rawBody, { pageId } = {}) {
  if (!isNumericId(pageId)) throw new Error('Invalid Messenger event');
  return parseEvents(rawBody, pageId);
}

/**
 * Normalize text events for every Page in the payload (one app serves many sellers' Pages).
 * Each event carries its own entry's page_id; the caller maps page_id to a seller and
 * ignores Pages that are not connected. Same fail-closed rules as parseMessengerEvents.
 */
export function parseMessengerEntries(rawBody) {
  return parseEvents(rawBody, null);
}

function parseEvents(rawBody, onlyPageId) {
  try {
    if (!Buffer.isBuffer(rawBody) || rawBody.length < 1 || rawBody.length > MAX_BODY_BYTES) throw new Error();
    const body = JSON.parse(rawBody.toString('utf8'));
    if (!isRecord(body) || body.object !== 'page' || !Array.isArray(body.entry) ||
        body.entry.length > MAX_EVENTS) throw new Error();
    const parsed = [];
    let count = 0;
    for (const entry of body.entry) {
      if (!isRecord(entry) || !isNumericId(entry.id) || (onlyPageId !== null && entry.id !== onlyPageId)) throw new Error();
      const pageId = entry.id;
      if (!hasOwn(entry, 'messaging')) continue;
      if (!Array.isArray(entry.messaging)) throw new Error();
      count += entry.messaging.length;
      if (count > MAX_EVENTS) throw new Error();
      for (const event of entry.messaging) {
        if (!isRecord(event)) throw new Error();
        // Delivery receipts, read receipts and other subscribed fields have no message.
        if (!hasOwn(event, 'message')) continue;
        const message = event.message;
        if (!isRecord(message)) throw new Error();
        if (hasOwn(message, 'is_echo') && typeof message.is_echo !== 'boolean') throw new Error();
        // Echo events originate from the Page and their recipient is the customer.
        if (message.is_echo === true) continue;
        if (!isRecord(event.recipient) || event.recipient.id !== pageId) throw new Error();
        if (!hasOwn(message, 'text')) continue; // Attachments are not read by this MVP.
        if (!isText(message.text) || !isEventId(message.mid) || !isRecord(event.sender) ||
            !isNumericId(event.sender.id) || event.sender.id === pageId ||
            !Number.isSafeInteger(event.timestamp) || event.timestamp < 0) throw new Error();
        parsed.push({
          provider_event_id: message.mid,
          sender_id: event.sender.id,
          page_id: pageId,
          text: message.text,
          timestamp: event.timestamp,
        });
      }
    }
    return parsed;
  } catch {
    // Never include customer text, account tokens or the malformed payload in errors.
    throw new Error('Invalid Messenger event');
  }
}

/**
 * One outbound attempt; caller controls live-send opt-in and durable delivery state.
 * A timeout may occur AFTER Meta accepted the message. Do not blindly retry it.
 */
export async function sendMessengerReply({
  pageId, pageToken, graphVersion, recipientId, text, fetchImpl = globalThis.fetch,
} = {}) {
  let timeout;
  try {
    if (!isNumericId(pageId) || !isNumericId(recipientId) || pageId === recipientId ||
        typeof pageToken !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(pageToken) ||
        typeof graphVersion !== 'string' || !GRAPH_VERSION.test(graphVersion) ||
        !isText(text) || typeof fetchImpl !== 'function') throw new Error();

    const controller = new AbortController();
    timeout = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    timeout.unref?.();
    const response = await fetchImpl(`https://graph.facebook.com/${graphVersion}/${pageId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pageToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: recipientId },
        messaging_type: 'RESPONSE',
        message: { text },
      }),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response || response.ok !== true) throw new Error();
    const rawResponse = await response.text();
    if (rawResponse.length > 16384) throw new Error();
    const result = JSON.parse(rawResponse);
    if (!isRecord(result) || hasOwn(result, 'error') || !isEventId(result.message_id) ||
        result.recipient_id !== recipientId) throw new Error();
    return { message_id: result.message_id, recipient_id: result.recipient_id };
  } catch {
    // A fetch exception can contain the URL/body/header. Intentionally discard it.
    throw new Error('Messenger reply failed');
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------- Facebook Login: a seller connects their own Page ----------------

const GRAPH_TIMEOUT_MS = 10000;
const PAGE_TOKEN = /^[\x21-\x7e]{20,8192}$/;
// Page roles that may send messages for the Page.
const MESSAGING_TASKS = ['MESSAGING', 'MODERATE', 'MANAGE'];
export const LOGIN_SCOPES = ['pages_show_list', 'pages_messaging', 'pages_manage_metadata'];

const appSecretProof = (token, appSecret) => createHmac('sha256', appSecret).update(token).digest('hex');

/** The Facebook dialog where the seller logs in and chooses which Pages to share. */
export function facebookLoginUrl({ appId, graphVersion, redirectUri, state, configId }) {
  if (!isNumericId(appId) || !GRAPH_VERSION.test(graphVersion || '') || !/^[a-f0-9]{64}$/.test(state)) throw new Error('Invalid Facebook login settings');
  const params = new URLSearchParams({ client_id: appId, redirect_uri: redirectUri, state, response_type: 'code' });
  // Facebook Login for Business uses a configuration ID; classic Facebook Login uses scopes.
  if (configId) params.set('config_id', configId);
  else params.set('scope', LOGIN_SCOPES.join(','));
  return `https://www.facebook.com/${graphVersion}/dialog/oauth?${params}`;
}

/** One Graph API call to the fixed origin. Errors never carry tokens, URLs or response bodies. */
async function graph(fetchImpl, graphVersion, path, { method = 'GET', query = {}, token } = {}) {
  let timeout;
  try {
    if (!GRAPH_VERSION.test(graphVersion || '') || typeof fetchImpl !== 'function') throw new Error();
    const controller = new AbortController();
    timeout = setTimeout(() => controller.abort(), GRAPH_TIMEOUT_MS);
    timeout.unref?.();
    const response = await fetchImpl(`https://graph.facebook.com/${graphVersion}/${path}?${new URLSearchParams(query)}`, {
      method, headers: token ? { Authorization: `Bearer ${token}` } : {},
      redirect: 'error', credentials: 'omit', cache: 'no-store', signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok || raw.length > 262144) throw new Error();
    const result = JSON.parse(raw);
    if (!isRecord(result) || hasOwn(result, 'error')) throw new Error();
    return result;
  } catch {
    throw new Error('Facebook request failed');
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Turns the login code into the seller's Pages that can send messages, each with a long-lived Page token.
 * The user token is used only here and never stored.
 */
export async function pagesFromLoginCode({ appId, appSecret, graphVersion, redirectUri, code, fetchImpl = globalThis.fetch }) {
  if (typeof code !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(code)) throw new Error('Facebook request failed');
  const short = await graph(fetchImpl, graphVersion, 'oauth/access_token',
    { query: { client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code } });
  if (typeof short.access_token !== 'string' || !PAGE_TOKEN.test(short.access_token)) throw new Error('Facebook request failed');
  // A long-lived user token gives Page tokens that do not expire.
  const long = await graph(fetchImpl, graphVersion, 'oauth/access_token',
    { query: { grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: short.access_token } });
  const userToken = typeof long.access_token === 'string' && PAGE_TOKEN.test(long.access_token) ? long.access_token : short.access_token;
  const accounts = await graph(fetchImpl, graphVersion, 'me/accounts', {
    token: userToken, query: { fields: 'id,name,access_token,tasks', limit: '100', appsecret_proof: appSecretProof(userToken, appSecret) },
  });
  if (!Array.isArray(accounts.data)) throw new Error('Facebook request failed');
  return accounts.data
    .filter(p => isRecord(p) && isNumericId(p.id) && typeof p.access_token === 'string' && PAGE_TOKEN.test(p.access_token) &&
      (!Array.isArray(p.tasks) || p.tasks.some(task => MESSAGING_TASKS.includes(task))))
    .slice(0, 100)
    .map(p => ({ id: p.id, name: String(p.name || `Page ${p.id}`).slice(0, 200), token: p.access_token }));
}

/** Asks Facebook to send this Page's messages to our webhook (subscribe) or to stop (unsubscribe). */
export async function setPageSubscription({ pageId, pageToken, appSecret, graphVersion, subscribe, fetchImpl = globalThis.fetch }) {
  if (!isNumericId(pageId) || typeof pageToken !== 'string' || !PAGE_TOKEN.test(pageToken)) throw new Error('Facebook request failed');
  const query = { appsecret_proof: appSecretProof(pageToken, appSecret), ...(subscribe ? { subscribed_fields: 'messages' } : {}) };
  const result = await graph(fetchImpl, graphVersion, `${pageId}/subscribed_apps`, { method: subscribe ? 'POST' : 'DELETE', token: pageToken, query });
  if (result.success !== true) throw new Error('Facebook request failed');
}
