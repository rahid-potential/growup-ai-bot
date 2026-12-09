/**
 * Subscription plans. Prices are in paisa (BDT × 100). ai_replies is the monthly
 * number of Claude-written replies; catalogue/rule replies are always unlimited.
 */
export const PLANS = Object.freeze({
  free: Object.freeze({ id: 'free', name: 'Free', price_minor: 0, ai_replies: 100,
    features: ['Unlimited catalogue replies', '100 AI replies / month', 'Order dashboard', 'Human handoff'] }),
  basic: Object.freeze({ id: 'basic', name: 'Basic', price_minor: 49900, ai_replies: 1500,
    features: ['Everything in Free', '1,500 AI replies / month', 'CSV product import', 'Email support'] }),
  pro: Object.freeze({ id: 'pro', name: 'Pro', price_minor: 149900, ai_replies: 6000,
    features: ['Everything in Basic', '6,000 AI replies / month', 'Priority support', 'Early access to new channels'] }),
});

export const PAID_PLANS = ['basic', 'pro'];
export const PAYMENT_METHODS = ['bkash', 'nagad'];
export const PLAN_DAYS = 30;
export const DAY_MS = 86400000;

export function publicPlans() {
  return Object.values(PLANS).map(plan => ({ ...plan, features: [...plan.features] }));
}

/** The calendar month used for AI usage counters, e.g. "2026-12" (UTC). */
export const usageMonth = (now = Date.now()) => new Date(now).toISOString().slice(0, 7);
