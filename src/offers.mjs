/**
 * Seller offers: every discount is worked out here, from the seller's saved offers, never by the AI.
 * The rule bot, the AI moderator and the database (when the order is saved) all use these functions,
 * so the price a customer is shown is the price the order is saved with.
 *
 * An offer: { id, name, kind: 'percent'|'amount'|'free_delivery', value, skus: [], min_order_minor,
 *             code: '' | 'EID10', starts_at, ends_at (ms), active }
 *   percent:       value % off each item (1-90)
 *   amount:        value (paisa) off each item
 *   free_delivery: no delivery fee
 * Only one offer applies to an order: the one that saves the customer the most.
 */
import { DHAKA_OFFSET_MS } from './plans.mjs';

export const OFFER_KINDS = ['percent', 'amount', 'free_delivery'];
export const MAX_OFFERS = 30;
export const normalizeCode = code => String(code ?? '').trim().toUpperCase();
export const validCode = code => /^[A-Z0-9_-]{3,20}$/.test(code);

export const isRunning = (offer, now = Date.now()) => Boolean(offer?.active) && offer.starts_at <= now && now < offer.ends_at;
const appliesTo = (offer, sku) => !offer.skus?.length || offer.skus.includes(sku);

/** Money off one item. Whole taka when the price is whole taka; the item never drops below 1 paisa. */
export function unitDiscount(offer, price) {
  let off = 0;
  if (offer.kind === 'percent') {
    off = Math.floor(price * offer.value / 100);
    if (price % 100 === 0) off = Math.floor(off / 100) * 100;
  } else if (offer.kind === 'amount') off = offer.value;
  return Math.max(0, Math.min(off, price - 1));
}

/**
 * The amounts for one cart line. code: the coupon the customer gave (offers with a code need it).
 * Returns { subtotal_minor, discount_minor, delivery_fee_minor, delivery_discount_minor, total_minor,
 *           offer_id, offer_name, code } where offer_* are '' when no offer applies.
 */
export function quote({ offers = [], sku, unit_price_minor: price, quantity, delivery_fee_minor: delivery, code = '', now = Date.now() }) {
  const subtotal = price * quantity, given = normalizeCode(code);
  let best = null;
  for (const offer of offers) {
    if (!isRunning(offer, now) || !appliesTo(offer, sku) || subtotal < (offer.min_order_minor || 0)) continue;
    if (offer.code && offer.code !== given) continue;
    const itemsOff = offer.kind === 'free_delivery' ? 0 : unitDiscount(offer, price) * quantity;
    const deliveryOff = offer.kind === 'free_delivery' ? delivery : 0;
    const saving = itemsOff + deliveryOff;
    if (saving > 0 && (!best || saving > best.saving)) best = { offer, itemsOff, deliveryOff, saving };
  }
  return {
    subtotal_minor: subtotal, delivery_fee_minor: delivery,
    discount_minor: best?.itemsOff ?? 0, delivery_discount_minor: best?.deliveryOff ?? 0,
    total_minor: subtotal + delivery - (best?.saving ?? 0),
    offer_id: best?.offer.id ?? '', offer_name: best?.offer.name ?? '', code: best?.offer.code ?? '',
  };
}

/** The price shown next to a product: a running offer anyone gets (no code, no minimum), or null. */
export function shownPrice(offers, product, now = Date.now()) {
  let best = null;
  for (const offer of offers) {
    if (!isRunning(offer, now) || offer.code || offer.min_order_minor || offer.kind === 'free_delivery' || !appliesTo(offer, product.sku)) continue;
    const off = unitDiscount(offer, product.price_minor);
    if (off > 0 && (!best || off > best.off)) best = { off, offer };
  }
  return best ? { price_minor: product.price_minor - best.off, offer_name: best.offer.name } : null;
}

const taka = minor => (minor % 100 ? (minor / 100).toFixed(2) : String(minor / 100));
const dhakaDay = (ms, language) => new Date(ms + DHAKA_OFFSET_MS).toLocaleDateString(language === 'bn' ? 'bn-BD' : 'en-GB',
  { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** One line about an offer, for customers. Coupon codes are never written out. */
export function describeOffer(offer, language = 'en', products = []) {
  const bn = language === 'bn';
  const what = offer.kind === 'percent' ? (bn ? `${offer.value}% ছাড়` : `${offer.value}% off`)
    : offer.kind === 'amount' ? (bn ? `প্রতিটিতে ৳${taka(offer.value)} ছাড়` : `BDT ${taka(offer.value)} off each item`)
      : (bn ? 'ফ্রি ডেলিভারি' : 'free delivery');
  const names = offer.skus?.length
    ? [...new Set(offer.skus.map(sku => products.find(p => p.sku === sku)?.name || sku))].slice(0, 5).join(', ') : '';
  const on = names ? (bn ? ` (${names})` : ` on ${names}`) : (bn ? ' (সব পণ্যে)' : ' on all products');
  const min = offer.min_order_minor ? (bn ? `, ৳${taka(offer.min_order_minor)} বা বেশি অর্ডারে` : `, for orders of BDT ${taka(offer.min_order_minor)} or more`) : '';
  const until = bn ? `, ${dhakaDay(offer.ends_at - 1, language)} পর্যন্ত` : `, until ${dhakaDay(offer.ends_at - 1, language)}`;
  const coupon = offer.code ? (bn ? ' (কুপন কোড লাগবে)' : ' (needs a coupon code)') : '';
  return `${offer.name}: ${what}${on}${min}${until}${coupon}`;
}

/** Offers customers may hear about right now: running ones without a code. */
export const publicOffers = (offers, now = Date.now()) => offers.filter(o => isRunning(o, now) && !o.code);
