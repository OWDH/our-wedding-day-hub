"use strict";
const { createHash, randomUUID } = require("node:crypto");
const { invoiceSubscriptionId, stripeObjectId, membershipPlanFromSubscription } = require("./membership");
const hash = s => createHash("sha256").update(s).digest("hex");
const consentKey = sessionId => hash("owdh:opt-in:v1:" + sessionId);
const disclosure = "vendor-meta-checkout-v1";
const eventTypes = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);

// Called by the authenticated checkout route. Do not store any match data by
// default. Reused sessions must honour the latest choice, including opt-out.
async function recordChoice(db, req, session, uid, enabled) {
  if (!enabled || !session.livemode || session.status !== "open" || session.client_reference_id !== uid) return;
  const choice = db.collection("vendorAdChoices").doc(consentKey(session.id));
  const ua = req.headers["user-agent"];
  if (req.body?.measurement !== disclosure || typeof ua !== "string" || !ua || ua.length > 1024 ||
      !Number.isSafeInteger(session.expires_at)) {
    await choice.delete();
    return;
  }
  await choice.set({ version: disclosure, allowed: true, ua, subject: hash(uid),
    at: Math.floor(Date.now()/1000), expireAt: new Date((session.expires_at + 86400)*1000) });
}

// Only the first collected payment for an OWDH membership. A paid setup
// fee is actual revenue even when recurring billing starts after a trial.
function subscriptionSignal({ session:s, subscription:sub, invoice:i, vendor:v, choice:c, now }) {
  if (!s?.livemode || !sub?.livemode || !i?.livemode || !s.id?.startsWith("cs_live_") ||
      s.mode !== "subscription" || s.status !== "complete" || s.payment_status !== "paid" ||
      !s.client_reference_id || s.client_reference_id !== s.metadata?.firebaseUid ||
      sub.metadata?.firebaseUid !== s.client_reference_id || !sub.id || !i.id ||
      stripeObjectId(s.subscription) !== sub.id || stripeObjectId(s.invoice) !== i.id ||
      invoiceSubscriptionId(i) !== sub.id || !stripeObjectId(s.customer) ||
      [sub.customer,i.customer,v?.stripeCustomerId].some(id=>stripeObjectId(id)!==stripeObjectId(s.customer)) ||
      !v?.subscriptionActive || v.paymentStatus !== "paid" || v.stripeSubscriptionId !== sub.id ||
      v.stripeCheckoutSessionId !== s.id || !["active","trialing"].includes(sub.status) ||
      !membershipPlanFromSubscription(sub) || i.billing_reason !== "subscription_create" ||
      i.status !== "paid" || i.paid_out_of_band || i.currency !== "aud" || s.currency !== i.currency ||
      !Number.isSafeInteger(i.amount_paid) || i.amount_paid <= 0 || i.amount_paid !== s.amount_total) return;
  const at = i.status_transitions?.paid_at;
  const email = String(s.customer_details?.email || "").trim().toLowerCase();
  if (!Number.isSafeInteger(at) || at > now || now-at > 86400 || !email.includes("@") ||
      c?.allowed !== true || c.version !== disclosure || c.subject !== hash(s.client_reference_id) ||
      !Number.isSafeInteger(c.at) || c.at > at || c.at < s.created - 60 ||
      !Number.isSafeInteger(s.created) || typeof c.ua !== "string" || !c.ua || c.ua.length>1024) return;
  return {
    event_name:"Subscribe", event_time:at, action_source:"website",
    event_source_url:"https://ourweddingdayhub.com/payment-required.html",
    event_id:"owdh_sub_" + hash("owdh:subscription:v1:" + sub.id),
    user_data:{ em:[hash(email)], client_user_agent:c.ua },
    custom_data:{ currency:"AUD", value:i.amount_paid/100, content_name:"Vendor membership" }
  };
}

async function sendOnce(db, signal, token, post=fetch) {
  const ref = db.collection("vendorAdDeliveries").doc(signal.event_id);
  const owner = randomUUID();
  const acquired = await db.runTransaction(async tx => {
    const state = (await tx.get(ref)).data();
    if (state?.done) return false;
    if (state?.until > Date.now()) throw new Error("Conversion in flight");
    tx.set(ref, {owner, until:Date.now()+60000});
    return true;
  });
  if (!acquired) return "duplicate";
  // Same event ID on every retry, including uncertain timeouts. No raw
  // response body, secret, customer or payment information in logs.
  const response = await post("https://graph.facebook.com/v25.0/27805407655781132/events", {
    method:"POST", signal:AbortSignal.timeout(8000),
    headers:{Authorization:"Bearer "+token, "Content-Type":"application/json"},
    body:JSON.stringify({data:[signal]})
  });
  if (!response.ok || (await response.json()).events_received !== 1) throw new Error("Subscription delivery unconfirmed");
  await ref.set({done:true, deliveredAt:new Date()});
  return "accepted";
}

// A paid invoice alone may be settled outside Stripe. Check the payment
// and its captured charge before attributing money to this membership.
async function capturedPayment(stripe, invoice) {
  const payments = await stripe.invoicePayments.list({
    invoice:invoice.id, status:"paid", limit:2,
    expand:["data.payment.payment_intent.latest_charge"]
  });
  if (payments.has_more || payments.data.length !== 1) return false;
  const payment = payments.data[0];
  if (!payment.livemode || payment.status !== "paid" || stripeObjectId(payment.invoice) !== invoice.id ||
      payment.currency !== invoice.currency || payment.amount_paid !== invoice.amount_paid) return false;
  let charge;
  if (payment.payment?.type === "payment_intent") {
    const intent = payment.payment.payment_intent;
    if (!intent?.id || !intent.livemode || intent.status !== "succeeded" ||
        stripeObjectId(intent.customer) !== stripeObjectId(invoice.customer) ||
        intent.amount_received !== invoice.amount_paid || intent.currency !== invoice.currency) return false;
    charge = intent.latest_charge;
    if (stripeObjectId(charge?.payment_intent) !== intent.id) return false;
  } else if (payment.payment?.type === "charge" && stripeObjectId(payment.payment.charge)) {
    charge = await stripe.charges.retrieve(stripeObjectId(payment.payment.charge));
    if (charge.id !== stripeObjectId(payment.payment.charge)) return false;
  }
  return !!charge?.id && charge.livemode === true && charge.status === "succeeded" &&
    charge.captured === true && charge.paid === true && charge.refunded === false &&
    charge.disputed === false && charge.amount_refunded === 0 &&
    charge.amount_captured === invoice.amount_paid && charge.currency === invoice.currency &&
    stripeObjectId(charge.customer) === stripeObjectId(invoice.customer);
}

async function processSubscription({db, stripe, eventId, token, enabled, post, now=Math.floor(Date.now()/1000)}) {
  if (!enabled || !token) return;
  const event = await stripe.events.retrieve(eventId);
  if (!event.livemode || !eventTypes.has(event.type) || now-event.created > 86400) return;
  const s = event.data.object;
  if (s.mode !== "subscription" || s.payment_status !== "paid" || !s.client_reference_id ||
      !stripeObjectId(s.invoice) || !stripeObjectId(s.subscription)) return;
  const ref = db.collection("vendorAdChoices").doc(consentKey(s.id));
  const choice = (await ref.get()).data();
  if (choice?.allowed !== true) return;
  const [invoice, subscription, vendor] = await Promise.all([
    stripe.invoices.retrieve(stripeObjectId(s.invoice)),
    stripe.subscriptions.retrieve(stripeObjectId(s.subscription)),
    db.collection("vendors").doc(s.client_reference_id).get()
  ]);
  const signal = subscriptionSignal({session:s, invoice, subscription, vendor:vendor.data(), choice:(await ref.get()).data(), now});
  if (!signal || !await capturedPayment(stripe, invoice)) return;
  const latest = (await ref.get()).data();
  if (!latest?.allowed || latest.version !== disclosure || latest.at !== choice.at || latest.subject !== choice.subject) return;
  const result = await sendOnce(db, signal, token, post);
  await ref.delete();
  return result;
}

async function withdrawChoice(db, uid) {
  const vendor = (await db.collection("vendors").doc(uid).get()).data();
  const session = vendor?.stripeCheckoutSessionId;
  if (typeof session !== "string" || !session.startsWith("cs_live_")) return;
  const ref = db.collection("vendorAdChoices").doc(consentKey(session));
  await db.runTransaction(async tx => {
    if ((await tx.get(ref)).data()?.subject === hash(uid)) tx.delete(ref);
  });
}

module.exports = { withdrawChoice, recordChoice, processSubscription, subscriptionSignal, sendOnce, eventTypes, disclosure };
