import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';

export class AppError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const hash = value => createHash('sha256').update(value).digest('hex');
export const newToken = kind => `gup_${kind}_${randomBytes(32).toString('base64url')}`;

export function createVault(base64Key) {
  if (typeof base64Key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(base64Key)) {
    throw new Error('DATA_KEY must be a base64-encoded random 32-byte key. Run npm run setup.');
  }
  const key = Buffer.from(base64Key, 'base64');
  if (key.length !== 32) throw new Error('Invalid DATA_KEY');
  const fingerprintKey = hkdfSync('sha256', key, Buffer.from('growup-v1'), Buffer.from('message-fingerprint'), 32);
  return {
    fingerprint(value, context) {
      return createHmac('sha256', fingerprintKey).update(JSON.stringify([context, value])).digest('hex');
    },
    seal(value, context) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(context));
      const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    },
    open(value, context) {
      const encoded = Buffer.from(value, 'base64');
      if (encoded.length < 29) throw new Error('Invalid encrypted record');
      const cipher = createDecipheriv('aes-256-gcm', key, encoded.subarray(0, 12));
      cipher.setAAD(Buffer.from(context));
      cipher.setAuthTag(encoded.subarray(12, 28));
      return JSON.parse(Buffer.concat([cipher.update(encoded.subarray(28)), cipher.final()]).toString('utf8'));
    },
  };
}

export function objectKeys(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) {
    throw new AppError(400, 'Invalid fields');
  }
  return value;
}

export function cleanText(value, name, min = 1, max = 2000) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new AppError(400, `Invalid ${name}`);
  }
  return value.trim();
}

export function validProduct(input) {
  objectKeys(input, ['sku', 'name', 'variant', 'price_minor', 'stock', 'keywords']);
  if (typeof input.sku !== 'string' || !/^[A-Z0-9_-]{1,40}$/.test(input.sku)) throw new AppError(400, 'Invalid SKU');
  if (!Number.isSafeInteger(input.price_minor) || input.price_minor < 1 || input.price_minor > 100000000) {
    throw new AppError(400, 'Invalid price_minor');
  }
  if (!Number.isSafeInteger(input.stock) || input.stock < 0 || input.stock > 1000000) throw new AppError(400, 'Invalid stock');
  if (!Array.isArray(input.keywords) || input.keywords.length > 20) throw new AppError(400, 'Invalid keywords');
  return {
    sku: input.sku, name: cleanText(input.name, 'name', 1, 100),
    variant: cleanText(input.variant, 'variant', 1, 100), price_minor: input.price_minor, stock: input.stock,
    keywords: input.keywords.map(word => cleanText(word, 'keyword', 1, 60)),
  };
}

// Process-local limiter is deliberately a prototype limit, not a distributed quota system.
export function createLimiter(limit = 120, windowMs = 60000) {
  const entries = new Map();
  return key => {
    const now = Date.now();
    if (entries.size > 10000) {
      for (const [k, entry] of entries) if (entry.until <= now) entries.delete(k);
      if (entries.size > 10000 && !entries.has(key)) throw new AppError(429, 'Too many clients');
    }
    let entry = entries.get(key);
    if (!entry || entry.until <= now) { entry = { count: 0, until: now + windowMs }; entries.set(key, entry); }
    if (++entry.count > limit) throw new AppError(429, 'Too many requests; try again later');
  };
}

export async function readBody(req, maxBytes = 16384) {
  if ((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AppError(415, 'Content-Type must be application/json');
  }
  if (Number(req.headers['content-length']) > maxBytes) throw new AppError(413, 'Request too large');
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) throw new AppError(413, 'Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function parseJson(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw new AppError(400, 'Invalid JSON'); }
}
