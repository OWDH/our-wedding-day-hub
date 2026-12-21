"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PRICE_IDS } = require("./membership");
const { recordChoice, processSubscription, disclosure } = require("./vendor-subscription");
const now = Math.floor(Date.now()/1000);
function fixture() {
  const uid = "sample-vendor";
  const session = { id:"cs_live_synthetic", created:now-10, expires_at:now+2000, livemode:true,
    mode:"subscription", status:"complete", payment_status:"paid", client_reference_id:uid,
    metadata:{firebaseUid:uid}, customer_details:{email:"Vendor@example.test"},
    customer:"cus_fixture", subscription:"sub_fixture", invoice:"in_fixture", currency:"aud", amount_total:5000 };
  const subscription = {id:session.subscription, status:"trialing", livemode:true, metadata:session.metadata,
    items:{data:[{price:{id:PRICE_IDS.icon}}]}, customer:session.customer};
  const invoice = { id:session.invoice, livemode:true, currency:"aud", amount_paid:5000,
    parent:{subscription_details:{subscription:subscription.id}}, customer:session.customer,
    billing_reason:"subscription_create", status:"paid", status_transitions:{paid_at:now+2} };
  const vendor = { stripeCustomerId:session.customer, stripeSubscriptionId:subscription.id,
    stripeCheckoutSessionId:session.id, subscriptionActive:true, paymentStatus:"paid" };
  const event = { type:"checkout.session.completed", data:{object:session}, livemode:true, created:now };
  const data = new Map([["vendors/"+uid,vendor]]);
  const db = {collection:name=>({doc:id=>{
    const key=name+"/"+id;
    return {get:async()=>({data:()=>data.get(key)}), set:value=>data.set(key,value), delete:()=>data.delete(key)};
  }}),runTransaction:fn=>fn({get:ref=>ref.get(),set:(ref,val)=>ref.set(val),delete:ref=>ref.delete()})};
  const charge = {id:'ch_fixture',payment_intent:'pi_fixture',status:'succeeded',livemode:true,
    paid:true,captured:true,refunded:false,disputed:false,amount_refunded:0,customer:session.customer,
    currency:'aud',get amount_captured(){return invoice.amount_paid;}};
  const intent = {id:'pi_fixture',status:'succeeded',livemode:true,latest_charge:charge,
    customer:session.customer,currency:'aud',get amount_received(){return invoice.amount_paid;}};
  const payment = {livemode:true,status:'paid',invoice:invoice.id,currency:'aud',
    get amount_paid(){return invoice.amount_paid;},payment:{type:'payment_intent',payment_intent:intent}};
  const stripe = { invoicePayments:{list:async()=>({data:[payment],has_more:false})},events:{retrieve:async()=>event}, invoices:{retrieve:async()=>invoice},
    subscriptions:{retrieve:async()=>subscription} };
  const calls = [];
  const post = async (url, opts) => {
    calls.push(JSON.parse(opts.body).data[0]);
    return {ok:true,json:async()=>({events_received:1})};
  };
  const choose = (allowed=true)=>recordChoice(db, {headers:{"user-agent":"Test browser"},
    body:{measurement:allowed?disclosure:null}}, {...session,status:"open"},uid,true);
  const run = (options={})=>processSubscription({db,stripe,eventId:"evt_fixture",enabled:true,
    token:"fixture-only",post,now:now+10,...options});
  return {db,uid,charge,intent,payment,stripe,session,subscription,invoice,vendor,event,calls,choose,run,data};
}
test("only explicitly opted-in paid checkouts, once across retries and async notifications", async()=>{
  const f=fixture();
  await f.run();
  await f.choose();
  await f.run({enabled:false});
  await f.run({token:""});
  await f.choose(false);
  await f.run();
  assert.equal(f.calls.length,0);
  await f.choose();
  assert.equal(await f.run(),"accepted");
  f.event.type="checkout.session.async_payment_succeeded";
  await f.choose();
  assert.equal(await f.run(),"duplicate");
  assert.equal(f.calls.length,1);
  const signal=f.calls[0];
  assert.equal(signal.event_name,"Subscribe");
  assert.equal(signal.custom_data.value,50);
  assert.equal(signal.custom_data.currency,"AUD");
  assert.match(signal.user_data.em[0],/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(signal),/fixture|example.test|sample-vendor|cs_live/i);
});
test("regular new subscription reports actual amount including setup once",async()=>{
  const f=fixture(); f.subscription.status="active";
  f.session.amount_total=f.invoice.amount_paid=6725;
  await f.choose(); await f.run();
  assert.equal(f.calls[0].custom_data.value,67.25);
});
test("reject test, expired, incomplete, renewed, stale, mismatched and unverified purchases",async()=>{
  for (const change of [
    f=>f.event.livemode=false, f=>f.session.status="expired", f=>f.session.payment_status="unpaid",
    f=>f.invoice.billing_reason="subscription_cycle",f=>f.invoice.status="open",f=>f.invoice.amount_paid=0,
    f=>f.invoice.customer="cus_other", f=>f.invoice.amount_paid=1234, f=>f.vendor.subscriptionActive=false,
    f=>f.subscription.status="canceled", f=>f.invoice.status_transitions.paid_at=now-90000,
    f=>f.session.metadata.firebaseUid="other",f=>f.subscription.items.data=[]]) {
    const f=fixture(); await f.choose(); change(f); await f.run(); assert.equal(f.calls.length,0);
  }
});
test("rejected delivery does not mark success, retry uses the same opaque key",async()=>{
  const f=fixture(); await f.choose(); let id;
  await assert.rejects(f.run({post:async(_url, opts)=>{
    id=JSON.parse(opts.body).data[0].event_id;
    return {ok:true,json:async()=>({events_received:0})};
  }}),/unconfirmed/);
  const claim=f.data.get("vendorAdDeliveries/"+id);
  assert.ok(!claim.done); claim.until=0;
  await f.run(); assert.equal(f.calls[0].event_id,id);
});

test("withdrawing an open checkout prevents a later conversion", async()=>{
  const f=fixture();
  await f.choose();
  await require("./vendor-subscription").withdrawChoice(f.db,f.uid);
  await f.run();
  assert.equal(f.calls.length,0);
});

test("no conversion without captured, undisputed money from this invoice and customer", async()=>{
  for(const mutate of [
    f=>f.charge.captured=false, f=>f.charge.paid=false, f=>f.charge.refunded=true,
    f=>f.charge.amount_refunded=1, f=>f.charge.disputed=true, f=>f.charge.status="failed",
    f=>f.charge.livemode=false, f=>f.charge.customer="other", f=>f.intent.status="processing",
    f=>f.payment.status="open", f=>f.payment.invoice="other", f=>f.payment.currency="usd",
    f=>f.payment.payment.type="payment_record", f=>f.intent.latest_charge=null,
    f=>f.charge.payment_intent="other", f=>f.stripe.invoicePayments.list=async()=>({data:[]}),
    f=>f.stripe.invoicePayments.list=async()=>({data:[f.payment,f.payment]}),
    f=>f.stripe.invoicePayments.list=async()=>{await f.choose(false);return {data:[f.payment]};},
    f=>Object.defineProperty(f.charge,"amount_captured",{value:500}),
    f=>Object.defineProperty(f.intent,"amount_received",{value:600})
  ]) {
    const f=fixture(); await f.choose(); mutate(f);await f.run();
    assert.equal(f.calls.length,0,String(mutate));
  }
});
test("direct Stripe charge is verified against its invoice before sending", async()=>{
  const f=fixture();
  f.payment.payment={type:"charge",charge:f.charge.id};
  f.stripe.charges={retrieve:async id=>{assert.equal(id,f.charge.id);return f.charge;}};
  await f.choose();await f.run();assert.equal(f.calls.length,1);
});
