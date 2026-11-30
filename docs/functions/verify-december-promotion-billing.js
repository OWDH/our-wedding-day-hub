"use strict";

// Run against a dedicated Stripe sandbox. This program creates test customers,
// subscriptions and invoices and leaves them available for evidence review.
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const Stripe = require("stripe");
const { checkoutPriceMatches, invoiceSubscriptionId } = require("./membership");
const { firstRegularBillingMs, REGISTRATION_FEE_CENTS } = require("./december-promotion");

const PLANS = ["edit", "spotlight", "feature", "icon"];
const DAYS = [1, 10, 15, 28, 29, 30, 31];
const HOUR = 3600;

function sandboxConfiguration(env) {
  const key = env.OWDH_PROMOTION_SANDBOX_KEY || "";
  if (!/^sk_test_[A-Za-z0-9]+$/.test(key)) {
    throw new Error("A dedicated Stripe sandbox secret key is required.");
  }
  const prices = {};
  for (const name of ["setup", ...PLANS]) {
    const id = env[`STRIPE_PRICE_${name.toUpperCase()}`] || "";
    if (!/^price_[A-Za-z0-9]+$/.test(id)) throw new Error(`Set a sandbox Price ID for ${name}.`);
    prices[name] = id;
  }
  if (new Set(Object.values(prices)).size !== 5) throw new Error("Use five distinct sandbox prices.");
  return { key, prices };
}

async function advance(clocks, clockId, time) {
  await clocks.advance(clockId, { frozen_time: time });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const clock = await clocks.retrieve(clockId);
    if (clock.status === "ready") return;
    assert.equal(clock.status, "advancing", "Stripe test clock failed to advance.");
    await delay(1500);
  }
  throw new Error("Stripe test clock did not finish within two minutes.");
}

async function invoiceLines(stripe, invoiceId) {
  const lines = [];
  for await (const line of stripe.invoices.listLineItems(invoiceId, { limit: 100 })) {
    lines.push({
      price: line.pricing?.price_details?.price || line.price?.id,
      amount: line.amount,
      start: line.period.start
    });
  }
  return lines;
}

async function assertPaidInvoice(stripe, invoice, expectedAmount) {
  assert(invoice, "Expected a Stripe invoice.");
  assert.equal(invoice.livemode, false, "Expected a sandbox invoice.");
  assert.equal(invoice.currency, "aud", "Expected an AUD invoice.");
  assert.equal(invoice.status, "paid", "Expected a paid invoice.");
  assert.equal(invoice.total, expectedAmount, "Unexpected invoice total.");
  assert.equal(invoice.amount_paid, expectedAmount, "Unexpected collected amount.");
  return invoiceLines(stripe, invoice.id);
}

async function verifyRenewal(stripe, invoice, price, setupId, starts) {
  const lines = await assertPaidInvoice(stripe, invoice, price.unit_amount);
  assert.equal(invoice.billing_reason, "subscription_cycle");
  assert(!lines.some(line => line.price === setupId), "Registration fee repeated.");
  assert.equal(lines.length, 1, "Expected one renewal line.");
  assert.equal(lines[0].price, price.id, "Unexpected renewal plan.");
  assert.equal(lines[0].start, starts, "Unexpected renewal period start.");
}

async function verifyInitialInvoice(stripe, invoice, setupId, recurringId) {
  const lines = await assertPaidInvoice(stripe, invoice, REGISTRATION_FEE_CENTS);
  const setupLines = lines.filter(line => line.price === setupId);
  assert.equal(setupLines.length, 1, "Expected one registration fee.");
  assert.equal(setupLines[0].amount, REGISTRATION_FEE_CENTS);
  assert(lines.every(line => line.price === setupId
    || (line.price === recurringId && line.amount === 0)), "Unexpected initial charge.");
}

async function verifyCase(stripe, prices, plan, day) {
  const dayText = String(day).padStart(2, "0");
  const paidAt = Date.parse(`2026-12-${dayText}T12:00:00+11:00`);
  const trialEnd = firstRegularBillingMs(paidAt) / 1000;
  const februaryDay = String(Math.min(day, 28)).padStart(2, "0");
  const nextRenewal = Date.parse(`2027-03-${februaryDay}T12:00:00+11:00`) / 1000;
  const clocks = stripe.testHelpers.testClocks;
  const clock = await clocks.create({ frozen_time: paidAt / 1000, name: `OWDH December QA ${plan} ${day}` });
  const customer = await stripe.customers.create({ test_clock: clock.id });
  const method = await stripe.paymentMethods.attach("pm_card_visa", { customer: customer.id });
  const recurring = prices[plan];
  const subscription = await stripe.subscriptions.create({
    customer: customer.id,
    default_payment_method: method.id,
    collection_method: "charge_automatically",
    items: [{ price: recurring.id, quantity: 1 }],
    add_invoice_items: [{ price: prices.setup.id, quantity: 1 }],
    trial_end: trialEnd,
    metadata: { purpose: "owdh-december-promotion-sandbox" }
  });
  assert.equal(subscription.status, "trialing");
  assert.equal(subscription.trial_end, trialEnd);
  assert.equal(subscription.items.data.length, 1);
  assert.equal(subscription.items.data[0].price.id, recurring.id);

  const initial = await stripe.invoices.retrieve(subscription.latest_invoice);
  await verifyInitialInvoice(stripe, initial, prices.setup.id, recurring.id);

  const list = () => stripe.invoices.list({ subscription: subscription.id, limit: 10 });
  await advance(clocks, clock.id, trialEnd - 1);
  const duringTrial = await list();
  assert.equal(duringTrial.data.length, 1, "Unexpected invoice during the free period.");
  assert.equal(duringTrial.data[0].id, initial.id);

  await advance(clocks, clock.id, trialEnd);
  await advance(clocks, clock.id, trialEnd + 2 * HOUR);
  const first = await list();
  assert.equal(first.data.length, 2);
  await verifyRenewal(stripe, first.data.find(invoice => invoice.id !== initial.id),
    recurring, prices.setup.id, trialEnd);

  await advance(clocks, clock.id, nextRenewal);
  await advance(clocks, clock.id, nextRenewal + 2 * HOUR);
  const second = await list();
  assert.equal(second.data.length, 3);
  const previous = new Set(first.data.map(invoice => invoice.id));
  await verifyRenewal(stripe, second.data.find(invoice => !previous.has(invoice.id)),
    recurring, prices.setup.id, nextRenewal);

  console.log(JSON.stringify({
    plan, decemberDay: day, upfrontCents: initial.amount_paid, currency: "AUD",
    firstRenewalUtc: new Date(trialEnd * 1000).toISOString(),
    secondRenewalUtc: new Date(nextRenewal * 1000).toISOString(),
    renewalCents: recurring.unit_amount
  }));
}

const PURPOSE = "owdh-december-promotion-sandbox";
async function createHostedCheckout(stripe, prices, plan) {
  assert(PLANS.includes(plan), "Specify edit, spotlight, feature or icon.");
  // Hosted receipt fixture uses real sandbox time. The test clocks verify the
  // December calendar dates and subsequent billing separately.
  const trialEnd = Math.floor(Date.now() / 1000) + 7 * 24 * HOUR;
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    payment_method_types: ["card"],
    payment_method_collection: "always",
    line_items: [{ price: prices.setup.id, quantity: 1 }, { price: prices[plan].id, quantity: 1 }],
    success_url: "http://localhost:8000/?session_id={CHECKOUT_SESSION_ID}",
    cancel_url: "http://localhost:8000/",
    metadata: { purpose: PURPOSE, plan, trialEnd: String(trialEnd) },
    subscription_data: { trial_end: trialEnd }
  });
  assert(session.livemode === false && session.url, "Expected a hosted sandbox URL.");
  console.log("Open the sandbox URL locally and pay with an official Stripe test card.");
  console.log(session.url);
}

async function verifyHostedCheckout(stripe, prices, id) {
  assert(typeof id === "string" && /^cs_test_[A-Za-z0-9]+$/.test(id), "Expected a sandbox Checkout Session ID.");
  const session = await stripe.checkout.sessions.retrieve(id);
  assert(session.livemode === false && session.metadata?.purpose === PURPOSE, "Expected an OWDH sandbox fixture.");
  const { plan, trialEnd } = session.metadata;
  assert(PLANS.includes(plan), "Unexpected fixture plan.");
  assert(session.status === "complete" && session.payment_status === "paid", "Checkout payment is incomplete.");
  assert(session.currency === "aud" && session.amount_total === REGISTRATION_FEE_CENTS, "Unexpected Checkout amount.");
  assert(session.subscription && session.invoice, "Checkout must have a subscription and an invoice.");
  const [subscription, invoice] = await Promise.all([
    stripe.subscriptions.retrieve(session.subscription),
    stripe.invoices.retrieve(session.invoice)
  ]);
  assert(invoiceSubscriptionId(invoice) === subscription.id && invoice.customer === session.customer
    && subscription.customer === session.customer, "Checkout, invoice and subscription must agree.");
  assert(subscription.items.data.length === 1 && subscription.items.data[0].price.id === prices[plan].id,
    "Unexpected recurring Price.");
  assert(subscription.status === "trialing" && subscription.trial_end === Number(trialEnd), "Unexpected trial.");
  assert(subscription.default_payment_method, "Checkout did not save a subscription payment method.");
  await verifyInitialInvoice(stripe, invoice, prices.setup.id, prices[plan].id);
  console.log(JSON.stringify({
    plan, upfrontCents: invoice.amount_paid, currency: "AUD",
    subscriptionStatus: subscription.status, trialEndUtc: new Date(subscription.trial_end * 1000).toISOString()
  }));
}

async function run(command, argument) {
  const { key, prices: priceIds } = sandboxConfiguration(process.env);
  const stripe = new Stripe(key, { timeout: 10_000, maxNetworkRetries: 0 });
  const prices = {};
  for (const [name, id] of Object.entries(priceIds)) {
    const price = await stripe.prices.retrieve(id);
    assert(price.livemode === false && checkoutPriceMatches(name, price),
      `Sandbox price does not match the existing checkout contract for ${name}.`);
    prices[name] = price;
  }
  if (command === "checkout") return createHostedCheckout(stripe, prices, argument);
  if (command === "verify-checkout") return verifyHostedCheckout(stripe, prices, argument);
  const day = Number(command);
  assert(DAYS.includes(day), "Specify a required December day or a sandbox Checkout command.");
  for (const plan of PLANS) await verifyCase(stripe, prices, plan, day);
}

if (require.main === module) {
  run(process.argv[2], process.argv[3]).catch(error => {
    // API errors and assertion diffs can contain IDs. Limit failure output to the message.
    if (error instanceof assert.AssertionError) console.error(error.message);
    else if (error instanceof Stripe.errors.StripeError) console.error(error.type, error.code || "");
    else console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { sandboxConfiguration };
