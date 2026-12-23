/**
 * The plans a new database starts with. After that the admin edits plans on the Plans page
 * (stored in the plans and plan_versions tables). Prices are in paisa (BDT × 100). ai_replies is
 * the monthly number of AI replies; catalogue/rule replies are always unlimited.
 */
export const PLANS = Object.freeze({
  free: Object.freeze({ id: 'free', name: 'Free', price_minor: 0, ai_replies: 100,
    features: ['Unlimited catalogue replies', '100 AI replies / month', 'Order dashboard', 'Human handoff'] }),
  basic: Object.freeze({ id: 'basic', name: 'Basic', price_minor: 49900, ai_replies: 1500,
    features: ['Everything in Free', '1,500 AI replies / month', 'CSV product import', 'Email support'] }),
  pro: Object.freeze({ id: 'pro', name: 'Pro', price_minor: 149900, ai_replies: 6000,
    features: ['Everything in Basic', '6,000 AI replies / month', 'Priority support', 'Early access to new channels'] }),
});

export const PLAN_DAYS = 30;
export const DAY_MS = 86400000;
/** Bangladesh time is UTC+6 all year; a plan change "from 1 January" starts at midnight in Dhaka. */
export const DHAKA_OFFSET_MS = 6 * 3600000;
export const dhakaDate = (ms = Date.now()) => new Date(ms + DHAKA_OFFSET_MS).toISOString().slice(0, 10);

/** The calendar month used for AI usage counters, e.g. "2026-12" (UTC). */
export const usageMonth = (now = Date.now()) => new Date(now).toISOString().slice(0, 7);
