import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quote, shownPrice, describeOffer, unitDiscount } from '../src/offers.mjs';
import { advanceConversation, freshState } from '../src/engine.mjs';
import { runModerator } from '../src/agent.mjs';

const DAY = 86400000, NOW = Date.UTC(2026, 11, 25, 6, 0);
const offer = (o = {}) => ({ id: o.id || 'o1', name: 'Eid Offer', kind: 'percent', value: 10, skus: [], min_order_minor: 0, code: '',
  starts_at: NOW - DAY, ends_at: NOW + DAY, active: true, ...o });
const products = [
  { sku: 'TSHIRT-BLK-M', name: 'Cotton T-shirt', variant: 'Black / M', price_minor: 65000, stock: 10, keywords: ['tshirt', 'kalo', 'black'], available: true },
  { sku: 'BAG-BLUE', name: 'Tote bag', variant: 'Blue', price_minor: 45000, stock: 5, keywords: ['bag'], available: true },
];
const tenant = { id: 't1', name: 'Demo Clothing', delivery_fee_minor: 6000 };
const line = (offers, extra = {}) => quote({ offers, sku: 'TSHIRT-BLK-M', unit_price_minor: 65000, quantity: 2, delivery_fee_minor: 6000, now: NOW, ...extra });

test('offer maths: percent, taka off, free delivery, minimum order, products, dates, coupon codes, best offer wins', () => {
  assert.deepEqual(line([offer()]), { subtotal_minor: 130000, delivery_fee_minor: 6000, discount_minor: 13000, delivery_discount_minor: 0,
    total_minor: 123000, offer_id: 'o1', offer_name: 'Eid Offer', code: '' });
  // 15% of 649 taka = 97.35 -> whole taka 97 for a whole-taka price
  assert.equal(unitDiscount(offer({ value: 15 }), 64900), 9700);
  assert.equal(line([offer({ kind: 'amount', value: 5000 })]).discount_minor, 10000, 'taka off each item');
  assert.equal(unitDiscount(offer({ kind: 'amount', value: 999999 }), 65000), 64999, 'an item never drops to zero');
  const free = line([offer({ kind: 'free_delivery', value: 0 })]);
  assert.equal(free.delivery_discount_minor, 6000); assert.equal(free.total_minor, 130000);
  assert.equal(line([offer({ min_order_minor: 200000 })]).offer_name, '', 'minimum not reached');
  assert.equal(line([offer({ skus: ['BAG-BLUE'] })]).offer_name, '', 'other products only');
  assert.equal(line([offer({ skus: ['TSHIRT-BLK-M'] })]).discount_minor, 13000);
  assert.equal(line([offer({ starts_at: NOW + 1 })]).offer_name, '', 'not started');
  assert.equal(line([offer({ ends_at: NOW })]).offer_name, '', 'ended (the end time is not included)');
  assert.equal(line([offer({ active: false })]).offer_name, '', 'turned off');
  assert.equal(line([offer({ code: 'EID10' })]).offer_name, '', 'a coupon offer needs its code');
  assert.equal(line([offer({ code: 'EID10' })], { code: ' eid10 ' }).discount_minor, 13000);
  assert.equal(line([offer({ code: 'EID10' })], { code: 'EID11' }).offer_name, '');
  const best = line([offer({ id: 'a', name: 'Small', value: 5 }), offer({ id: 'b', name: 'Big', value: 20 }), offer({ id: 'c', name: 'Free', kind: 'free_delivery' })]);
  assert.equal(best.offer_name, 'Big'); assert.equal(best.discount_minor, 26000, 'one offer only, the one that saves most');
});

test('offer prices shown with products, and offer descriptions never reveal coupon codes', () => {
  assert.deepEqual(shownPrice([offer()], products[0], NOW), { price_minor: 58500, offer_name: 'Eid Offer' });
  assert.equal(shownPrice([offer({ code: 'EID10' })], products[0], NOW), null, 'coupon offers are not shown as a price');
  assert.equal(shownPrice([offer({ min_order_minor: 100000 })], products[0], NOW), null);
  assert.equal(shownPrice([offer({ kind: 'free_delivery' })], products[0], NOW), null);
  const text = describeOffer(offer({ code: 'SECRET99', kind: 'amount', value: 5000, min_order_minor: 100000 }), 'en', products);
  assert.doesNotMatch(text, /SECRET99/);
  assert.match(text, /BDT 50 off each item on all products, for orders of BDT 1000 or more, until 26 Dec \(needs a coupon code\)/);
  assert.match(describeOffer(offer({ skus: ['BAG-BLUE'] }), 'bn', products), /10% ছাড় \(Tote bag\)/);
});

test('rule-based bot: offer prices in lists, offer questions, coupon codes, and totals with the discount', () => {
  const offers = [offer(), offer({ id: 'o2', name: 'VIP', value: 25, code: 'VIP25' })];
  const step = (text, state, extra = {}) => advanceConversation({ text, state, products, tenant, offers, now: NOW, ...extra });
  assert.match(step('/catalog', freshState('en')).reply, /TSHIRT-BLK-M \| Cotton T-shirt \| Black \/ M \| BDT 650\.00 → BDT 585\.00 \(Eid Offer\)/);
  const asked = step('kono offer ache?', freshState('en')).reply;
  assert.match(asked, /Eid Offer: 10% off on all products/);
  assert.doesNotMatch(asked, /VIP/, 'coupon offers are not announced');
  // Without offers the seller's own rule answers as before.
  assert.doesNotMatch(step('kono offer ache?', freshState('en'), { offers: [], rules: [{ keywords: ['offer'], reply: 'No offers now.' }] }).reply, /Eid/);

  assert.match(step('/code NOPE', freshState('en')).reply, /not valid/);
  let r = step('/buy TSHIRT-BLK-M 2 vip25', freshState('en'));
  assert.match(r.reply, /Offer \(VIP\): -BDT 324\.00/);
  r = step('Nila Akter', r.state); r = step('01712345678', r.state); r = step('House 5, Road 3, Dhaka', r.state);
  assert.match(r.reply, /Offer \(VIP\): -BDT 324\.00\nTotal: BDT 1036\.00/);
  const done = step('/confirm', r.state);
  assert.deepEqual(done.action, { type: 'create_order', sku: 'TSHIRT-BLK-M', quantity: 2,
    customer: { name: 'Nila Akter', phone: '01712345678', address: 'House 5, Road 3, Dhaka' },
    unit_price_minor: 65000, delivery_fee_minor: 6000, code: 'VIP25', discount_minor: 32400, delivery_discount_minor: 0 });

  // The offer ends between the summary and /confirm: nothing is sent, the new total is shown.
  const late = step('/confirm', r.state, { now: NOW + 2 * DAY });
  assert.equal(late.action, undefined);
  assert.match(late.reply, /offer changed[\s\S]*Total: BDT 1360\.00/);
  assert.equal(step('/confirm', late.state, { now: NOW + 2 * DAY }).action.discount_minor, 0);
});

/** A pretend model that runs the given tools, then writes the text. */
function fake(tools, text) {
  const client = { messages: { create: async request => {
    const last = request.messages.at(-1);
    const ran = last.role === 'user' && Array.isArray(last.content);
    const results = request.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'tool_result').map(c => JSON.parse(c.content)) : []);
    if (tools.length && !ran) return { stop_reason: 'tool_use', content: tools.map(([name, input], i) => ({ type: 'tool_use', id: `t${i}`, name, input })) };
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: typeof text === 'function' ? text(results) : text }] };
  } } };
  return { provider: 'anthropic', client, model: 'test-model' };
}
const ai = (provider, text, state, offers, extra = {}) =>
  runModerator({ text, state, products, tenant, history: [], providers: [provider], offers, now: NOW, ...extra });

test('AI moderator: may talk about real offers with the code-made price; invented offers are still blocked', async () => {
  const offers = [offer()];
  // A real offer: the reply with the offer price passes.
  let r = await ai(fake([['search_products', { query: 'kalo tshirt' }]], res => `Ji ache! Eid Offer e 10% off, dam ${res[0].matches[0].offer_price_taka} taka.`), 'kalo tshirt ache?', undefined, offers);
  assert.equal(r.reply, 'Ji ache! Eid Offer e 10% off, dam 585 taka.');
  r = await ai(fake([['get_offers', {}]], 'Ekhon Eid Offer cholche: shob product e 10% discount.'), 'offer ache?', undefined, offers);
  assert.match(r.reply, /10% discount/);
  // No offers: the same words are blocked (no other provider, so the rule bot answers).
  assert.equal(await ai(fake([['search_products', { query: 'kalo tshirt' }]], 'Ji ache! 10% off, dam 585 taka.'), 'kalo tshirt ache?', undefined, []), null);
  assert.equal(await ai(fake([['get_offers', {}]], 'Ekhon 10% discount cholche.'), 'offer ache?', undefined, []), null);
  // A real offer does not let the AI invent a bigger one or another price.
  assert.equal(await ai(fake([['get_offers', {}]], 'Apnar jonno 30% off, dam 455 taka.'), 'offer ache?', undefined, offers), null);
  // "free" needs a free-delivery offer.
  assert.equal(await ai(fake([['get_offers', {}]], 'Delivery free!'), 'offer ache?', undefined, offers), null);
  assert.match((await ai(fake([['get_offers', {}]], 'Delivery free!'), 'offer ache?', undefined, [offer({ kind: 'free_delivery' })])).reply, /free/);
});

test('AI moderator: coupon codes are checked by code, used in the total, and the order carries the discount', async () => {
  const offers = [offer({ name: 'VIP', value: 25, code: 'VIP25' })];
  // get_offers never lists coupon offers.
  let r = await ai(fake([['get_offers', {}]], res => JSON.stringify(res[0])), 'offer ache?', undefined, offers);
  assert.doesNotMatch(r?.reply || '', /VIP25/);
  r = await ai(fake([['apply_coupon', { code: 'WRONG' }]], res => (res[0].ok ? 'Coupon kaj korche.' : 'Ei coupon code ta ekhon cholche na.')), 'code WRONG', undefined, offers);
  assert.equal(r.reply, 'Ei coupon code ta ekhon cholche na.');
  r = await ai(fake([['apply_coupon', { code: 'vip25' }], ['set_cart', { sku: 'TSHIRT-BLK-M', quantity: 2 }]],
    res => `Coupon dilam! Total ${res[1].cart.total_taka} taka.`), 'amar code vip25, 2ta M size', undefined, offers);
  assert.equal(r.reply, 'Coupon dilam! Total 1036 taka.');
  assert.equal(r.state.cart.discount_minor, 32400);
  r = await ai(fake([['set_customer_details', { name: 'Rahim Uddin', phone: '01712345678', address: 'House 5, Road 3, Dhanmondi, Dhaka' }], ['show_order_summary', {}]], 'Summary dekhun.'),
    'Rahim Uddin, 01712345678, House 5, Road 3, Dhanmondi, Dhaka', r.state, offers);
  assert.match(r.reply, /Offer \(VIP\): -BDT 324\.00\nTotal: BDT 1036\.00/);
  const summaryState = r.state;
  r = await ai(fake([['place_order', {}]], 'Dhonnobad!'), 'haa', summaryState, offers);
  assert.deepEqual([r.action.code, r.action.discount_minor, r.action.delivery_discount_minor], ['VIP25', 32400, 0]);
  // If the seller turned the offer off in the meantime, the yes does not place the order.
  r = await ai(fake([['place_order', {}]], res => (res[0].ok ? 'Done' : 'Dam bodleche, abar summary dekhai.')), 'haa', summaryState, [{ ...offers[0], active: false }]);
  assert.equal(r.action, null);
});
