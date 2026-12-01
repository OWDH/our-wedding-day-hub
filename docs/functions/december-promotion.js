"use strict";

const { isComplimentaryVendor, membershipPlanFromSubscription, stripeObjectId, invoiceSubscriptionId } = require("./membership");

const PROMOTION_CODE = "DECEMBER2026";
const START_MS = Date.parse("2026-12-01T00:00:00+11:00");
const END_MS = Date.parse("2027-01-01T00:00:00+11:00");
const CHECKOUT_MIN_LIFETIME_SECONDS = 31 * 60;
const FINAL_PAYMENT_MS = END_MS + CHECKOUT_MIN_LIFETIME_SECONDS * 1000;
const REGISTRATION_FEE_CENTS = 5000;
const formatter = new Intl.DateTimeFormat("en-AU", {
  timeZone: "Australia/Sydney",
  year: "numeric", month: "numeric", day: "numeric"
});
const AEDT_OFFSET_MS = 11 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function isWithinPromotion(instantMs) {
  return Number.isFinite(instantMs) && instantMs >= START_MS && instantMs < END_MS;
}

function promotionCodeStatus(input, nowMs) {
  if (input == null || (typeof input === "string" && !input.trim())) return "standard";
  if (typeof input !== "string" || input.trim().toUpperCase() !== PROMOTION_CODE) return "invalid";
  return isWithinPromotion(nowMs) ? "valid" : "outside_window";
}

function firstRegularBillingMs(paidAtMs) {
  if (!Number.isFinite(paidAtMs) || paidAtMs < START_MS || paidAtMs >= FINAL_PAYMENT_MS) {
    throw new RangeError("Payment timestamp is outside the December checkout window.");
  }

  const date = Object.fromEntries(formatter.formatToParts(paidAtMs)
    .filter(part => part.type !== "literal")
    .map(part => [part.type, Number(part.value)]));
  const targetMonth = date.month - 1 + 2;
  const lastDay = new Date(Date.UTC(date.year, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(date.day, lastDay);

  // The eligible dates and their February/March billing dates all fall in AEDT.
  const timeOfDayMs = (paidAtMs + AEDT_OFFSET_MS) % DAY_MS;
  return Date.UTC(date.year, targetMonth, targetDay) - AEDT_OFFSET_MS + timeOfDayMs;
}

function inWindow(seconds) {
  return isWithinPromotion(seconds * 1000);
}

function promotionError(message, status = 400) {
  return Object.assign(new Error(message), { status, promotionError: true });
}

function validateCode(value, enabled, seconds) {
  const state = promotionCodeStatus(value, seconds * 1000);
  if (state === "standard") return false;
  if (state === "invalid") throw promotionError("That promo code is invalid. No payment has been taken.");
  if (!enabled || state === "outside_window") {
    throw promotionError("This promotion is not available. No payment has been taken.", 409);
  }
  return true;
}

function trialEnd(paidAt) {
  return firstRegularBillingMs(paidAt * 1000) / 1000;
}

function checkoutTiming(now) {
  // Allow 60 seconds of API latency above Stripe's minimum 30-minute lifetime.
  const END = END_MS / 1000;
  const expiresAt = Math.max(now + CHECKOUT_MIN_LIFETIME_SECONDS, Math.min(now + 45 * 60, END));
  return { expiresAt, trialEndsAt: trialEnd(expiresAt - 1) };
}

function acceptsPayment(session, paidAt) {
  const startedAt = Number(session.metadata?.promotionStartedAt);
  return Number.isSafeInteger(startedAt) && inWindow(startedAt)
    && Number.isSafeInteger(paidAt) && paidAt >= startedAt
    && Number.isSafeInteger(session.expires_at)
    && session.expires_at === checkoutTiming(startedAt).expiresAt
    && paidAt < session.expires_at;
}

async function eligibleCustomer(stripe, vendor, uid, email) {
  const blocked = () => promotionError("This offer is available to new vendors only. No payment has been taken.", 403);
  if (isComplimentaryVendor(vendor) || vendor.foundingVendor || vendor.paidSetupFee
      || vendor.subscriptionActive || vendor.stripeSubscriptionId
      || (vendor.paymentStatus && !["pending", "unpaid"].includes(vendor.paymentStatus))) throw blocked();
  if (!email) throw blocked();
  const customers = new Map();
  if (vendor.stripeCustomerId) {
    const customer = await stripe.customers.retrieve(vendor.stripeCustomerId);
    if (customer.deleted || (customer.metadata?.firebaseUid && customer.metadata.firebaseUid !== uid)) throw blocked();
    customers.set(customer.id, customer);
  }
  for await (const customer of stripe.customers.list({ email, limit: 100 })) customers.set(customer.id, customer);
  for (const customer of customers.values()) {
    for await (const sub of stripe.subscriptions.list({ customer: customer.id, status: "all", limit: 100 })) {
      if (membershipPlanFromSubscription(sub) && !["incomplete", "incomplete_expired"].includes(sub.status)) throw blocked();
    }
  }
  const owned = [...customers.values()].find(customer =>
    customer.id === vendor.stripeCustomerId || customer.metadata?.firebaseUid === uid);
  if (owned && (owned.balance || Object.values(owned.invoice_credit_balance || {}).some(Boolean))) {
    throw promotionError("Contact support to verify the registration fee for this account.", 409);
  }
  return owned?.id || "";
}

async function paidRegistration(stripe, session, subscription) {
  const invoiceId = stripeObjectId(session.invoice);
  if (!invoiceId || session.payment_status !== "paid" || session.currency !== "aud"
      || session.amount_total !== REGISTRATION_FEE_CENTS || stripeObjectId(session.customer) !== stripeObjectId(subscription.customer)
      || stripeObjectId(session.subscription) !== subscription.id
      || subscription.metadata?.promotion !== PROMOTION_CODE || membershipPlanFromSubscription(subscription) !== session.metadata.plan) {
    throw new Error("December registration payment needs verification.");
  }
  const invoice = await stripe.invoices.retrieve(invoiceId);
  const paidAt = invoice.status_transitions?.paid_at;
  if (invoice.status !== "paid" || invoice.currency !== "aud" || invoice.amount_paid !== REGISTRATION_FEE_CENTS
      || !paidAt || stripeObjectId(invoice.customer) !== stripeObjectId(session.customer)
      || invoice.billing_reason !== "subscription_create" || invoiceSubscriptionId(invoice) !== subscription.id) {
    throw new Error("December registration invoice needs verification.");
  }
  return paidAt;
}

module.exports = {
  CODE: PROMOTION_CODE, FEE: REGISTRATION_FEE_CENTS, START_MS, END_MS, REGISTRATION_FEE_CENTS,
  promotionCodeStatus, firstRegularBillingMs, inWindow, validateCode, trialEnd, checkoutTiming, acceptsPayment,
  eligibleCustomer, paidRegistration, promotionError
};
