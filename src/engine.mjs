/**
 * Pure commerce conversation state machine.
 * The language model cannot set prices, quantities, customer details, or order status.
 * The caller must supply only the authenticated shop's products and customer's orders.
 * Offer discounts are worked out in src/offers.mjs from the seller's saved offers.
 */
import { describeOffer, isRunning, normalizeCode, publicOffers, quote, shownPrice } from './offers.mjs';
const STAGES = new Set(['browse', 'name', 'phone', 'address', 'confirm', 'human']);
const DIGITS = '০১২৩৪৫৬৭৮৯';
export const MAX_QUANTITY = 20;

export function normalizeDigits(value) {
  return String(value).replace(/[০-৯]/g, digit => String(DIGITS.indexOf(digit)));
}

const normalize = value => normalizeDigits(value).normalize('NFKC').toLowerCase().trim();
// Drop English contractions first so "what's" / "I'm" never become the sizes S / M.
const stripContractions = value => value.replace(/n['’]t\b/gu, '').replace(/['’](?:s|m|ll|re|ve|d)\b/gu, '');
const words = value => stripContractions(normalize(value)).match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];

const GREETING = /^(?:hi|hello|hey|start|salam|assalamu[ -]?alaikum|হাই|হ্যালো|সালাম|আসসালামু আলাইকুম)[!.\s]*$/i;
const ACKNOWLEDGEMENT = /^(?:thanks?(?: you)?|thank u|thx|ty|ok(?:ay|k)?|fine|great|nice|got it|accha|acha|achha|thik ache|ধন্যবাদ|ঠিক আছে|আচ্ছা|👍)[!.\s]*$/iu;
const HUMAN_REQUEST = /^(?:human|agent|seller|talk to (?:a |the )?(?:human|seller)|মানুষ|বিক্রেতা)$/i;
const COD_QUESTION = /^(?:cod|cash on delivery|payment|ক্যাশ অন ডেলিভারি|পেমেন্ট)[?!.\s]*$/i;
// "I was looking for a product" without saying which one.
const VAGUE_PRODUCT_REQUEST = /(?:\bkhuj\w*|\bkhoj\w*|looking for|want to buy|wanna buy|\bkinbo\b|\bkinte\b|\bkinmu\b|ekta jinis|kichu kin\w*|product lagbe|খুঁজ|খোঁজ|কিনতে|কিনব|একটা জিনিস|কিছু কিন)/iu;
const isDeliveryQuestion = raw => /(?:delivery|shipping|ডেলিভারি)/iu.test(raw) && /(?:charge|fee|cost|koto|dam|খরচ|চার্জ|কত)/iu.test(raw);

/** True only for free-text questions in the browse stage: the one place Claude may write the reply. */
export function needsAi(text, state, rules = [], products = null) {
  const stage = state && STAGES.has(state.stage) ? state.stage : 'browse';
  const raw = String(text ?? '').trim();
  if (stage !== 'browse' || !raw || raw.startsWith('/') || matchRule(raw, rules)) return false;
  if (Array.isArray(products) && isVagueProductRequest(raw, products)) return false;
  return !GREETING.test(raw) && !ACKNOWLEDGEMENT.test(raw) && !HUMAN_REQUEST.test(raw) &&
    !COD_QUESTION.test(raw) && !isDeliveryQuestion(raw);
}
export const amount = value => `BDT ${(value / 100).toFixed(2)}`;
/** A vague "looking for a product" message that names no catalogue product. */
export const isVagueProductRequest = (raw, products) => VAGUE_PRODUCT_REQUEST.test(raw) && !lexicalMatches(raw, products).length;
const choose = (language, english, bangla) => language === 'bn' ? bangla : english;
/** A product the seller marked unavailable is never offered, even when it still has stock. */
export const isAvailable = product => product?.available !== false;

/**
 * Bot replies a seller may rewrite from the portal. {shop}, {delivery_fee} and {product}
 * are filled in by the engine, so prices still come from the database.
 */
export const DEFAULT_REPLIES = {
  greeting: {
    label: 'Greeting (hi, hello, salam)',
    en: 'Hello! Welcome to {shop}.',
    bn: '{shop}-এ স্বাগতম!',
  },
  thanks: {
    label: 'Thank-you reply (thanks, ok, dhonnobad)',
    en: 'You’re welcome! Ask about any product, send /catalog to see everything, or /human to reach the seller.',
    bn: 'আপনাকেও ধন্যবাদ! যেকোনো পণ্য সম্পর্কে জিজ্ঞেস করুন, সব পণ্য দেখতে /catalog অথবা বিক্রেতার সাথে কথা বলতে /human লিখুন।',
  },
  delivery: {
    label: 'Delivery charge question',
    en: 'This shop’s delivery fee is {delivery_fee} per request. It is included in the review before confirmation. Payment is cash on delivery.',
    bn: 'এই দোকানে প্রতি অনুরোধের ডেলিভারি খরচ {delivery_fee}। নিশ্চিত করার আগে মোট হিসাবে এটি দেখানো হবে। পেমেন্ট ক্যাশ অন ডেলিভারি।',
  },
  payment: {
    label: 'Payment / COD question',
    en: 'This shop accepts cash-on-delivery order requests only. I do not collect payment or card details.',
    bn: 'এই দোকান শুধু ক্যাশ অন ডেলিভারি অর্ডারের অনুরোধ নেয়। আমি পেমেন্ট বা কার্ডের তথ্য নিই না।',
  },
  human: {
    label: 'Customer asks for the seller (/human)',
    en: 'I have passed this conversation to the seller. Automated replies are paused. Your next messages will be saved for the seller to review.',
    bn: 'কথোপকথনটি বিক্রেতার কাছে দেওয়া হয়েছে। স্বয়ংক্রিয় উত্তর বন্ধ আছে। আপনার পরের বার্তাগুলো বিক্রেতার জন্য রাখা হবে।',
  },
  unavailable: {
    label: 'Product marked unavailable',
    en: 'Sorry, {product} is not available right now. Send /human to ask the seller when it will be back.',
    bn: 'দুঃখিত, {product} এখন পাওয়া যাচ্ছে না। কবে পাওয়া যাবে জানতে /human লিখুন।',
  },
  ask_product: {
    label: 'Customer is looking for a product but did not say which',
    en: 'Sure, happy to help! Which product are you looking for? Tell me the name, colour or size. We have: {products}.',
    bn: 'অবশ্যই, সাহায্য করতে পারলে ভালো লাগবে! কোন পণ্য খুঁজছেন? নাম, রং বা মাপ বলুন। আমাদের আছে: {products}।',
  },
  not_found: {
    label: 'Product not found',
    en: 'Sorry, I could not find that in this shop’s catalogue. Try a product name (for example “black t-shirt”), send /catalog to see everything, or /human to ask the seller.',
    bn: 'দুঃখিত, দোকানের ক্যাটালগে এটি খুঁজে পাইনি। পণ্যের নাম লিখে খুঁজুন (যেমন “কালো টি-শার্ট”), সব পণ্য দেখতে /catalog অথবা বিক্রেতাকে জিজ্ঞেস করতে /human লিখুন।',
  },
};

/**
 * Starter keyword replies every new shop gets, so sellers see how keyword replies work.
 * Sellers edit or delete them on the Bot replies page. Keywords are phrases that do not
 * appear in product questions, so they never take over a product search.
 */
export const DEFAULT_RULES = [
  {
    keywords: ['return', 'exchange', 'ferot', 'bodlano', 'ফেরত', 'বদলানো'],
    reply: 'Returns and exchanges: send /human with your order reference and the seller will help you.\n' +
      'ফেরত বা বদলের জন্য অর্ডার রেফারেন্সসহ /human লিখুন, বিক্রেতা আপনাকে সাহায্য করবেন।',
  },
  {
    keywords: ['delivery time', 'kobe pabo', 'koto din lagbe', 'কবে পাব', 'কত দিন লাগবে'],
    reply: 'Delivery usually takes 1–3 days inside Dhaka and 3–5 days outside Dhaka.\n' +
      'ঢাকার ভেতরে সাধারণত ১–৩ দিন এবং ঢাকার বাইরে ৩–৫ দিনে ডেলিভারি হয়।',
  },
  {
    keywords: ['discount', 'offer', 'chhar', 'ছাড়', 'অফার'],
    reply: 'Prices in our catalogue are the current prices. Any offer is shown with the product.\n' +
      'ক্যাটালগের দামই বর্তমান দাম। কোনো অফার থাকলে পণ্যের সাথেই দেখানো হয়।',
  },
  {
    keywords: ['shop location', 'dokan kothay', 'apnader address', 'দোকান কোথায়'],
    reply: '{shop} is an online shop. We deliver all over Bangladesh with cash on delivery.\n' +
      '{shop} একটি অনলাইন দোকান। আমরা সারা বাংলাদেশে ক্যাশ অন ডেলিভারিতে পণ্য পাঠাই।',
  },
  {
    keywords: ['contact', 'jogajog', 'যোগাযোগ', 'call korbo'],
    reply: 'Send /human and the seller will reply to you here.\n' +
      'বিক্রেতার সাথে কথা বলতে /human লিখুন, বিক্রেতা এখানেই উত্তর দেবেন।',
  },
];

function fill(template, vars) {
  return template.replace(/\{(shop|delivery_fee|product|products)\}/g, (_, name) => vars[name] ?? '');
}

/** The first seller keyword rule (rules come newest first) whose keyword, a word or phrase, appears in the message, or null. */
export function matchRule(text, rules) {
  if (!Array.isArray(rules) || !rules.length) return null;
  const said = words(text);
  const contains = phrase => phrase.length > 0 &&
    said.some((_, start) => phrase.every((word, i) => said[start + i] === word));
  return rules.find(rule => Array.isArray(rule.keywords) && rule.keywords.some(keyword => contains(words(keyword)))) ?? null;
}

const COLOURS = [
  ['black', 'kalo', 'কালো'], ['blue', 'nil', 'neel', 'নীল'],
  ['red', 'lal', 'লাল'], ['white', 'shada', 'sada', 'সাদা'],
  ['green', 'sobuj', 'shobuj', 'সবুজ'], ['pink', 'golapi', 'গোলাপি'],
  ['yellow', 'holud', 'হলুদ'], ['brown', 'বাদামি'], ['grey', 'gray', 'ধূসর'],
];
const SIZES = [
  ['xs'], ['s', 'small', 'ছোট'], ['m', 'medium', 'মিডিয়াম', 'মাঝারি'],
  ['l', 'large', 'লার্জ'], ['xl'], ['xxl', '2xl'], ['xxxl', '3xl'],
];
const STOP_WORDS = new Set(words(
  'a an the this that is are have has do you your i me my want need please can could ' +
  'show tell about available availability price cost stock size colour color of for to in ' +
  'buy order how much what any ache ase achey achee asey ache naki ki koto dam daam ' +
  'lagbe chai chay den diben ta eta ekta ekti amake amar apnar apnader korbo korte ' +
  'আছে কি দাম কত চাই দেখান দেখাও কিনতে কিনবো নিব নেব একটা একটি আপনার আপনাদের আমাকে আমার'
));

function productWords(product) {
  return new Set(words([product.sku, product.name, product.variant, ...(product.keywords ?? [])].join(' ')));
}

/** Explicit colour/size constraints must not silently become a different variant. */
export function attributeCompatible(text, product) {
  const queryWords = new Set(words(text));
  const available = productWords(product);
  for (const group of [...COLOURS, ...SIZES]) {
    if (group.some(word => queryWords.has(word)) && !group.some(word => available.has(word))) return false;
  }
  return true;
}

export function lexicalMatches(text, products) {
  const query = normalize(text);
  const queryWords = words(text).filter(word => !STOP_WORDS.has(word) && !/^\d+$/.test(word));
  const scored = products.map(product => {
    const available = productWords(product);
    const exactSku = query.includes(normalize(product.sku));
    const score = exactSku ? 1000 : queryWords.filter(word => available.has(word)).length;
    return { product, score };
  }).filter(({ product, score }) => score > 0 && attributeCompatible(text, product));
  return scored.sort((a, b) => b.score - a.score).map(item => item.product).slice(0, 5);
}

/** "BDT 1200.00", or "BDT 1200.00 → BDT 1080.00 (Eid Offer)" while an offer for everyone is running. */
export function priceText(product, offers = [], now = Date.now()) {
  const offer = shownPrice(offers, product, now);
  return offer ? `${amount(product.price_minor)} → ${amount(offer.price_minor)} (${offer.offer_name})` : amount(product.price_minor);
}

function listItems(products, language, offers = [], now = Date.now()) {
  if (!products.length) return choose(language, 'There are no products in this catalogue yet.', 'এই ক্যাটালগে এখনো কোনো পণ্য নেই।');
  const lines = products.map(product =>
    // Customers see price and whether an item is available, never the stock count.
    `${product.sku} | ${product.name} | ${product.variant || '-'} | ${priceText(product, offers, now)}` +
    (!isAvailable(product) ? ` | ${choose(language, 'Unavailable', 'পাওয়া যাচ্ছে না')}`
      : product.stock > 0 ? '' : ` | ${choose(language, 'Out of stock', 'স্টক শেষ')}`)
  );
  // Leave room for the caller's instructions within Messenger's text-message limit.
  // Keep every displayed product line complete: never clip a SKU, name or variant.
  const budget = 1400;
  if (lines.join('\n').length <= budget) return lines.join('\n');
  const footer = count => choose(language,
    `Showing ${count} of ${products.length} items in this list. Search by product name or exact SKU to narrow the results.`,
    `এই তালিকার ${products.length}টি পণ্যের মধ্যে ${count}টি দেখানো হয়েছে। নির্দিষ্ট পণ্য পেতে নাম বা সম্পূর্ণ SKU দিয়ে খুঁজুন।`);
  const visible = [];
  let length = 0;
  for (const line of lines) {
    const nextLength = length + (visible.length ? 1 : 0) + line.length;
    if (nextLength + 1 + footer(visible.length + 1).length > budget) break;
    visible.push(line);
    length = nextLength;
  }
  return [...visible, footer(visible.length)].join('\n');
}

/** Checkout field checks, shared by the step-by-step checkout and the AI moderator. */
export const validName = raw => /^[\p{L}\p{M} .'-]{2,100}$/u.test(raw) && /\p{L}/u.test(raw);
export function normalizePhone(raw) {
  let phone = normalizeDigits(String(raw)).replace(/[\s()-]/g, '');
  if (phone.startsWith('+880')) phone = '0' + phone.slice(4);
  else if (phone.startsWith('880')) phone = '0' + phone.slice(3);
  return /^01[3-9]\d{8}$/.test(phone) ? phone : null;
}
export const validAddress = raw => raw.length >= 10 && raw.length <= 300 && !/[\u0000-\u001f\u007f]/u.test(raw) && !raw.startsWith('/');
/** Distinct product names for "we have: ..." (no prices). */
export const productNames = products => [...new Set(products.filter(isAvailable).map(p => p.name))].slice(0, 6).join(', ');

function help(language) {
  return choose(language,
    'I’m this shop’s automated assistant. I can help with products and cash-on-delivery order requests.\n' +
    '/catalog — see products\n/buy SKU [quantity] — start an order request\n' +
    '/code CODE — use a coupon code\n/orders — see your requests\n/human — ask the seller\n/cancel — discard the current draft\n' +
    '/lang bn or /lang en — choose language\nAsk a product question in English, Bangla, or Banglish.',
    'আমি এই দোকানের স্বয়ংক্রিয় সহকারী। পণ্য এবং ক্যাশ অন ডেলিভারি অর্ডারের অনুরোধে সাহায্য করি।\n' +
    '/catalog — পণ্য দেখুন\n/buy SKU [quantity] — অর্ডারের অনুরোধ শুরু করুন\n' +
    '/code CODE — কুপন কোড ব্যবহার করুন\n' +
    '/orders — আপনার অনুরোধগুলো দেখুন\n/human — বিক্রেতার সাহায্য নিন\n/cancel — বর্তমান খসড়া বাতিল করুন\n' +
    '/lang bn বা /lang en — ভাষা বদলান\nবাংলা, ইংরেজি বা বাংলিশে পণ্য সম্পর্কে প্রশ্ন করতে পারেন।'
  );
}

/** The order summary. mode 'chat' asks for a plain yes instead of the /confirm command (AI moderator). */
export function summary(state, product, language, mode = 'command') {
  const cart = state.cart;
  const off = (cart.discount_minor || 0) + (cart.delivery_discount_minor || 0);
  const total = cart.unit_price_minor * cart.quantity + cart.delivery_fee_minor - off;
  const offerLine = off ? choose(language, `Offer (${cart.offer_name}): -${amount(off)}\n`, `অফার (${cart.offer_name}): -${amount(off)}\n`) : '';
  return choose(language,
    `Please review your request:\n${product.name} (${product.variant})\nSKU: ${cart.sku}\n` +
    `Quantity: ${cart.quantity}\nUnit price: ${amount(cart.unit_price_minor)}\n` +
    `Delivery: ${amount(cart.delivery_fee_minor)}\n${offerLine}Total: ${amount(total)}\n` +
    `Payment: cash on delivery\nName: ${state.customer.name}\nPhone: ${state.customer.phone}\n` +
    `Address: ${state.customer.address}\n` +
    (mode === 'chat' ? 'Reply "yes" to send this order request to the seller, or tell me what to change. '
      : 'Send /confirm to submit these details to the seller, or /cancel to discard them. ') +
    'Seller approval is required. Stock is not reserved and no payment is taken here.',
    `আপনার অনুরোধটি যাচাই করুন:\n${product.name} (${product.variant})\nSKU: ${cart.sku}\n` +
    `পরিমাণ: ${cart.quantity}\nএকক মূল্য: ${amount(cart.unit_price_minor)}\n` +
    `ডেলিভারি: ${amount(cart.delivery_fee_minor)}\n${offerLine}মোট: ${amount(total)}\n` +
    `পেমেন্ট: ক্যাশ অন ডেলিভারি\nনাম: ${state.customer.name}\nফোন: ${state.customer.phone}\n` +
    `ঠিকানা: ${state.customer.address}\n` +
    (mode === 'chat' ? 'অর্ডারের অনুরোধ বিক্রেতার কাছে পাঠাতে "হ্যাঁ" লিখুন, অথবা কী বদলাতে হবে বলুন। '
      : 'বিক্রেতার কাছে এই তথ্য পাঠাতে /confirm লিখুন। বাতিল করতে /cancel লিখুন। ') +
    'বিক্রেতার অনুমোদন প্রয়োজন। পণ্য সংরক্ষিত হয়নি এবং এখানে কোনো পেমেন্ট নেওয়া হচ্ছে না।'
  );
}

/**
 * The cart with today's database price, delivery fee and the best offer it qualifies for
 * (cart.code is a coupon the customer gave). Used by the rule bot and the AI moderator.
 */
export function priceCart(cart, product, tenant, offers = [], now = Date.now()) {
  const q = quote({ offers, sku: product.sku, unit_price_minor: product.price_minor, quantity: cart.quantity,
    delivery_fee_minor: tenant.delivery_fee_minor, code: cart.code, now });
  return { ...cart, unit_price_minor: product.price_minor, delivery_fee_minor: tenant.delivery_fee_minor,
    discount_minor: q.discount_minor, delivery_discount_minor: q.delivery_discount_minor, offer_name: q.offer_name };
}
export const sameQuote = (a, b) => ['unit_price_minor', 'delivery_fee_minor', 'discount_minor', 'delivery_discount_minor']
  .every(key => (a[key] || 0) === (b[key] || 0));
/** The order action, with the amounts the database checks again before saving. */
export const orderAction = (cart, customer) => ({ type: 'create_order', sku: cart.sku, quantity: cart.quantity, customer: { ...customer },
  unit_price_minor: cart.unit_price_minor, delivery_fee_minor: cart.delivery_fee_minor,
  code: cart.code || '', discount_minor: cart.discount_minor || 0, delivery_discount_minor: cart.delivery_discount_minor || 0 });
/** A coupon the customer typed that matches one of the seller's running offers (normalised), or ''. */
export const knownCode = (offers, code, now = Date.now()) => {
  const c = normalizeCode(code);
  return c && offers.some(o => o.code === c && isRunning(o, now)) ? c : '';
};
export const OFFER_QUESTION = /\b(?:offers?|discounts?|deals?|sale|chhar|chaar)\b|অফার|ছাড়|ছাড়|ডিসকাউন্ট/iu;
function offersText(offers, products, language, now) {
  const list = publicOffers(offers, now).slice(0, 5);
  if (!list.length) return null;
  return choose(language, 'Offers running now:\n', 'এখন চলছে এই অফারগুলো:\n') +
    list.map(o => `• ${describeOffer(o, language, products)}`).join('\n') + '\n' +
    choose(language, 'The offer price is added automatically when you order.', 'অর্ডার করলে অফারের দাম নিজে থেকেই যোগ হবে।');
}

export function freshState(language) {
  return { stage: 'browse', language, unknown_count: 0 };
}

export function advanceConversation({ text, state, products = [], tenant, orders = [], intent = null, replies = {}, rules = [], offers = [], now = Date.now() }) {
  const current = state && STAGES.has(state.stage) ? structuredClone(state) : freshState('en');
  current.language = current.language === 'bn' ? 'bn' : 'en';
  const raw = String(text ?? '').trim();
  const command = normalizeDigits(raw);

  // A customer message can never undo a seller handoff, even through a command.
  if (current.stage === 'human') return { reply: null, state: current };
  if (current.stage === 'browse' && /[\u0980-\u09ff]/u.test(raw)) current.language = 'bn';
  let language = current.language;
  const answer = reply => ({ reply, state: current });
  const vars = { shop: tenant?.name ?? '', delivery_fee: amount(tenant?.delivery_fee_minor ?? 0), products: productNames(products) };
  // The seller's own wording when they saved one for this language, else the built-in text.
  const say = (key, extra = {}) => fill(replies?.[key]?.[language] || DEFAULT_REPLIES[key][language], { ...vars, ...extra });
  const list = items => listItems(items, language, offers, now);

  if (/^\/lang(?:\s|$)/i.test(command)) {
    const match = /^\/lang\s+(bn|en)$/i.exec(command);
    if (!match) return answer('Use /lang bn or /lang en.');
    current.language = language = match[1].toLowerCase();
    return answer(choose(language, 'Language changed to English.', 'এখন থেকে বাংলায় উত্তর দেওয়া হবে।'));
  }

  if (/^\/human$/i.test(command) || HUMAN_REQUEST.test(command)) {
    current.stage = 'human';
    return answer(say('human'));
  }
  if (/^\/cancel$/i.test(command)) return {
    reply: choose(language, 'The current draft is discarded. Existing submitted requests are unchanged. Use /catalog to continue.', 'বর্তমান খসড়া বাতিল হয়েছে। আগে জমা দেওয়া অনুরোধ অপরিবর্তিত আছে। চালিয়ে যেতে /catalog লিখুন।'),
    state: freshState(language),
  };
  if (/^\/help$/i.test(command)) return answer(help(language));
  if (/^\/catalog$/i.test(command)) return answer(
    list(products.slice(0, 30)) + '\n' +
    choose(language, 'To choose a specific variant: /buy SKU 1. A catalogue listing does not reserve stock.', 'নির্দিষ্ট ভ্যারিয়েন্ট নিতে লিখুন: /buy SKU 1। তালিকা দেখলে পণ্য সংরক্ষিত হয় না।')
  );
  if (/^\/orders$/i.test(command)) return answer(orders.length
    ? orders.slice(-10).map(order => `${order.id} | ${order.sku} × ${order.quantity} | ${amount(order.total_minor)} | ${order.status}`).join('\n')
    : choose(language, 'There are no order requests in this conversation.', 'এই কথোপকথনে কোনো অর্ডারের অনুরোধ নেই।'));

  if (/^\/code(?:\s|$)/i.test(command)) {
    const code = knownCode(offers, command.slice(5), now);
    if (!code) return answer(choose(language, 'That coupon code is not valid right now.', 'এই কুপন কোডটি এখন চালু নেই।'));
    current.code = code;
    if (current.cart) current.cart.code = code;
    if (current.stage === 'confirm') {
      const product = products.find(item => item.sku === current.cart.sku);
      if (product) {
        current.cart = priceCart(current.cart, product, tenant, offers, now);
        return answer(choose(language, 'Coupon added.\n', 'কুপন যোগ হয়েছে।\n') + summary(current, product, language));
      }
    }
    return answer(choose(language, 'Coupon saved. It is used in your order total if the order qualifies.', 'কুপন রাখা হয়েছে। অর্ডারটি শর্ত পূরণ করলে মোট দামে ছাড় যোগ হবে।'));
  }

  if (/^\/buy(?:\s|$)/i.test(command)) {
    if (current.stage !== 'browse') return answer(choose(language, 'Finish the current draft or send /cancel before starting another.', 'নতুন অনুরোধের আগে বর্তমান খসড়া শেষ করুন অথবা /cancel লিখুন।'));
    const match = /^\/buy\s+([A-Z0-9_-]{1,40})(?:\s+(\d{1,5}))?(?:\s+([A-Z0-9_-]{3,20}))?$/i.exec(command);
    const quantity = match ? Number(match[2] ?? 1) : 0;
    if (!match || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) return answer(choose(language,
      `Use /buy SKU quantity, with a whole quantity from 1 to ${MAX_QUANTITY}. Example: /buy TSHIRT-BLK-M 1`,
      `লিখুন /buy SKU quantity। পরিমাণ 1 থেকে ${MAX_QUANTITY}-এর মধ্যে পূর্ণসংখ্যা হতে হবে। উদাহরণ: /buy TSHIRT-BLK-M 1`));
    const product = products.find(item => item.sku === match[1].toUpperCase());
    if (!product) return answer(choose(language, 'That SKU is not in this shop’s catalogue. Use /catalog to select a listed variant.', 'এই SKU দোকানের ক্যাটালগে নেই। তালিকাভুক্ত ভ্যারিয়েন্ট বাছতে /catalog লিখুন।'));
    if (!isAvailable(product)) return answer(say('unavailable', { product: `${product.name} (${product.sku})` }));
    if (product.stock < quantity) return answer(choose(language,
      product.stock > 0 ? `Sorry, we do not have ${quantity} of ${product.sku} available right now. Please choose a smaller quantity or send /human to ask the seller.` : `Sorry, ${product.sku} is out of stock right now. Send /human to ask the seller when it will be back.`,
      product.stock > 0 ? `দুঃখিত, এই মুহূর্তে ${product.sku} ${quantity}টি নেই। কম পরিমাণ বাছুন অথবা বিক্রেতাকে জিজ্ঞেস করতে /human লিখুন।` : `দুঃখিত, ${product.sku} এখন স্টকে নেই। কবে আসবে জানতে /human লিখুন।`));
    if (match[3] && !knownCode(offers, match[3], now)) return answer(choose(language, 'That coupon code is not valid right now. Send the /buy command again without it, or check the code.', 'এই কুপন কোডটি এখন চালু নেই। কোড ছাড়া আবার /buy লিখুন, অথবা কোডটি দেখে নিন।'));
    const code = knownCode(offers, match[3], now) || knownCode(offers, current.code, now);
    current.cart = priceCart({ sku: product.sku, quantity, code }, product, tenant, offers, now);
    current.customer = {};
    current.stage = 'name';
    const c = current.cart, off = c.discount_minor + c.delivery_discount_minor;
    const offerNote = off ? choose(language, ` Offer (${c.offer_name}): -${amount(off)}.`, ` অফার (${c.offer_name}): -${amount(off)}।`) : '';
    return answer(choose(language,
      `${product.name} (${product.variant}), quantity ${quantity}. Unit price: ${amount(product.price_minor)}; delivery: ${amount(tenant.delivery_fee_minor)}.${offerNote}\nWhat name should the seller use for this order request? You can send /cancel at any time.`,
      `${product.name} (${product.variant}), পরিমাণ ${quantity}। একক মূল্য: ${amount(product.price_minor)}; ডেলিভারি: ${amount(tenant.delivery_fee_minor)}।${offerNote}\nঅর্ডারের অনুরোধে কোন নাম ব্যবহার করবেন? যেকোনো সময় /cancel লিখতে পারেন।`));
  }

  if (current.stage === 'name') {
    if (!validName(raw)) return answer(choose(language,
      'Please enter a name using 2–100 letters/spaces. Use /cancel to leave checkout.',
      '2–100 অক্ষরের একটি নাম লিখুন। অর্ডারের খসড়া বাদ দিতে /cancel লিখুন।'));
    current.customer.name = raw;
    current.stage = 'phone';
    return answer(choose(language, 'What is your Bangladesh mobile number? Use 01XXXXXXXXX or +8801XXXXXXXXX.', 'আপনার বাংলাদেশের মোবাইল নম্বর লিখুন: 01XXXXXXXXX অথবা +8801XXXXXXXXX।'));
  }
  if (current.stage === 'phone') {
    const phone = normalizePhone(raw);
    if (!phone) return answer(choose(language,
      'Please enter a valid Bangladesh mobile-number format, such as 01XXXXXXXXX. I check the number format; ownership is not verified here.',
      'বাংলাদেশের সঠিক ফরম্যাটের মোবাইল নম্বর লিখুন: 01XXXXXXXXX। আমি নম্বরের ফরম্যাট যাচাই করি; এখানে নম্বরের মালিকানা যাচাই করা হয় না।'));
    current.customer.phone = phone;
    current.stage = 'address';
    return answer(choose(language, 'Please enter the delivery address, including area and city (10–300 characters).', 'এলাকা ও শহরসহ ডেলিভারির ঠিকানা লিখুন (10–300 অক্ষর)।'));
  }
  if (current.stage === 'address') {
    if (!validAddress(raw)) return answer(choose(language,
      'Please provide a delivery address with area and city, using 10–300 characters.', 'এলাকা ও শহরসহ 10–300 অক্ষরের ডেলিভারির ঠিকানা লিখুন।'));
    current.customer.address = raw;
    const product = products.find(item => item.sku === current.cart.sku);
    if (!product || !isAvailable(product) || product.stock < current.cart.quantity) return {
      reply: choose(language, 'That quantity is no longer available. The draft has been cleared. Please use /catalog or /human.', 'এই পরিমাণ পণ্য এখন আর নেই। খসড়া মুছে দেওয়া হয়েছে। /catalog অথবা /human লিখুন।'),
      state: freshState(language),
    };
    current.cart = priceCart(current.cart, product, tenant, offers, now);
    current.stage = 'confirm';
    return answer(summary(current, product, language));
  }
  if (current.stage === 'confirm') {
    if (!/^\/confirm$/i.test(command)) return answer(choose(language,
      'Send /confirm to submit the reviewed request, /cancel to discard it, or /human for help.',
      'যাচাই করা অনুরোধ জমা দিতে /confirm, বাতিল করতে /cancel অথবা সাহায্যের জন্য /human লিখুন।'));
    const product = products.find(item => item.sku === current.cart.sku);
    if (!product || !isAvailable(product) || product.stock < current.cart.quantity) return {
      reply: choose(language, 'That quantity is no longer available. No order request was submitted. Please use /catalog or /human.', 'এই পরিমাণ পণ্য এখন আর নেই। অর্ডারের অনুরোধ জমা হয়নি। /catalog অথবা /human লিখুন।'),
      state: freshState(language),
    };
    const fresh = priceCart(current.cart, product, tenant, offers, now);
    if (!sameQuote(fresh, current.cart)) {
      current.cart = fresh;
      return answer(choose(language, 'The price, delivery fee or offer changed. Review the updated amount and confirm again.\n', 'মূল্য, ডেলিভারি খরচ অথবা অফার বদলেছে। নতুন মোট যাচাই করে আবার নিশ্চিত করুন।\n') + summary(current, product, language));
    }
    return {
      reply: choose(language,
        'Your order request has been submitted. Seller confirmation is pending. Stock is not reserved, and no payment has been taken. Use /orders to check its status.',
        'আপনার অর্ডারের অনুরোধ জমা হয়েছে। বিক্রেতার অনুমোদন বাকি আছে। পণ্য সংরক্ষিত হয়নি এবং কোনো পেমেন্ট নেওয়া হয়নি। অবস্থা জানতে /orders লিখুন।'),
      state: freshState(language),
      action: orderAction(current.cart, current.customer),
    };
  }

  if (raw.startsWith('/')) return answer(choose(language, 'That command is not available here. Use /help for commands.', 'এই কমান্ডটি এখানে নেই। কমান্ড দেখতে /help লিখুন।'));
  // While the seller runs offers, an offer question gets the offers themselves (worded by the code).
  if (OFFER_QUESTION.test(raw)) {
    const text = offersText(offers, products, language, now);
    if (text) { current.unknown_count = 0; return answer(text); }
  }
  // The seller's keyword rules come before every built-in reply, so the seller decides what is said.
  const rule = matchRule(raw, rules);
  if (rule) {
    current.unknown_count = 0;
    return answer(fill(rule.reply, vars));
  }
  if (GREETING.test(raw)) return answer(`${say('greeting')}\n${help(language)}`);
  if (ACKNOWLEDGEMENT.test(raw)) return answer(say('thanks'));
  if (isDeliveryQuestion(raw)) return answer(say('delivery'));
  if (COD_QUESTION.test(raw)) return answer(say('payment'));
  if (isVagueProductRequest(raw, products)) {
    current.unknown_count = 0;
    return answer(say('ask_product'));
  }

  const handoffNotice = choose(language,
    'I have passed the conversation to the seller and paused automated replies.',
    'কথোপকথনটি বিক্রেতার কাছে দেওয়া হয়েছে এবং স্বয়ংক্রিয় উত্তর বন্ধ আছে।');
  const buyHint = choose(language,
    'Choose one explicitly with /buy SKU quantity. I cannot offer an unlisted price or variant.',
    'নির্দিষ্ট পণ্য বাছতে /buy SKU quantity লিখুন। তালিকার বাইরের মূল্য বা ভ্যারিয়েন্ট দেওয়া যাবে না।');

  // Claude-written answer (already checked for prices/digits). Exact product lines always come from the database.
  if (intent && typeof intent.answer === 'string' && typeof intent.handoff === 'boolean') {
    if (intent.handoff) {
      current.stage = 'human';
      return answer(`${intent.answer ? `${intent.answer}\n` : ''}${handoffNotice}`);
    }
    const order = Array.isArray(intent.skus) ? intent.skus : [];
    const picked = order.map(sku => products.find(product => product.sku === sku)).filter(Boolean).slice(0, 5);
    current.unknown_count = 0;
    return answer(picked.length ? `${intent.answer}\n${list(picked)}\n${buyHint}` : intent.answer);
  }

  const local = lexicalMatches(raw, products);
  const allowedIntent = new Set(Array.isArray(intent?.skus) ? intent.skus.filter(sku => typeof sku === 'string') : []);
  const suggested = products.filter(product => allowedIntent.has(product.sku) && attributeCompatible(raw, product)).slice(0, 5);
  const matches = local.length ? local : suggested;
  if (matches.length) {
    current.unknown_count = 0;
    return answer(choose(language,
      'These catalogue items may match. Check the exact colour and size before choosing:\n',
      'ক্যাটালগের এই পণ্যগুলো মিলতে পারে। বাছার আগে সঠিক রং ও মাপ যাচাই করুন:\n') +
      list(matches) + '\n' + buyHint);
  }

  const requestedAttribute = [...COLOURS, ...SIZES].some(group => group.some(word => new Set(words(raw)).has(word)));
  if (requestedAttribute && products.length) return answer(choose(language,
    'I could not verify that requested colour/size combination. These are available catalogue alternatives; none is an exact-match promise:\n',
    'আপনার চাওয়া রং ও মাপের সমন্বয়টি যাচাই করা যায়নি। নিচে ক্যাটালগের বিকল্পগুলো আছে; এগুলোকে হুবহু মিল বলা হচ্ছে না:\n') + list(products.slice(0, 5)));

  // One unknown message gets a hint; a second one in a row goes to the seller.
  current.unknown_count = (Number.isSafeInteger(current.unknown_count) ? current.unknown_count : 0) + 1;
  if (current.unknown_count < 2) return answer(say('not_found'));
  current.stage = 'human';
  return answer(choose(language,
    'I cannot answer that reliably from the shop’s catalogue. ',
    'দোকানের ক্যাটালগ থেকে এই প্রশ্নের নির্ভরযোগ্য উত্তর পাওয়া যাচ্ছে না। ') + handoffNotice);
}
