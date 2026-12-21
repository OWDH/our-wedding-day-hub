"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const crypto = require("node:crypto");
const read = file => fs.readFileSync(__dirname + "/../" + file, "utf8");
const signup = read("signup.html");
const success = read("payment-success.html");

test("only newly persisted vendor profiles trigger registration", async () => {
  const calls = [];
  const state = { role: "vendor" };
  const context = { state, window: { zaraz: { track: (...args) => calls.push(args) } },
    crypto: crypto.webcrypto, setTimeout, clearTimeout };
  vm.runInNewContext(signup.slice(signup.indexOf("  function withTimeout"), signup.indexOf("  window.handleSignup =")), context);
  await context.reportNewVendor(false, false);
  await context.reportNewVendor(true, true);
  state.role = "couple";
  await context.reportNewVendor(true, false);
  assert.equal(calls.length, 0);
  state.role = "vendor";
  await context.reportNewVendor(true, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "CompleteRegistration");
  assert.equal(calls[0][1].registration_type, "vendor");
  assert.deepEqual(Object.keys(calls[0][1]).sort(), ["event_id", "registration_type"]);
  assert.match(signup, /const createdVendor = await retryOnce[^\n]+vendors[^\n]+\n\s+await retryOnce[^\n]+ensureRegistrationCategories[^\n]+\n\s+await reportNewVendor\(createdVendor, hasFoundingInvite\)/);
  assert.equal(signup.match(/track\('CompleteRegistration'/g).length, 1);
  context.window.zaraz.track = async () => { throw new Error("blocked"); };
  await context.reportNewVendor(true, false);
  context.window.zaraz = undefined;
  await context.reportNewVendor(true, false);
});

function purchaseHarness(sessionId, window) {
  const context = { sessionId, window, TextEncoder, crypto: crypto.webcrypto, setTimeout, console };
  vm.runInNewContext(success.slice(success.indexOf("  const PURCHASE_DEDUPE_PREFIX"),success.indexOf("  async function confirmWithStripe")), context);
  return context.trackVerifiedPurchase;
}
test("one verified payment signal on reload, no raw Checkout ID or test payments", async () => {
  const calls = [];
  const store = new Map();
  const window = { localStorage: { getItem:k=>store.get(k), setItem:(k,v)=>store.set(k,v) },
    zaraz: { track: (...args)=>calls.push(args) }, fbq: () => assert.fail("second tracker") };
  const session_id = "cs_live_synthetic_fixture";
  const purchase = purchaseHarness(session_id, window);
  const confirmed = { verified:true, session_id, payment_status:"paid", amount_total:5000, currency:"aud" };
  for (const invalid of [{serverMeasurementMode:true},{verified:false},{payment_status:"unpaid"},{amount_total:0},{session_id:"cs_live_other"}]) {
    assert.equal(await purchase({...confirmed,...invalid}),false);
  }
  assert.equal(await purchaseHarness("cs_test_fixture",window)({...confirmed,session_id:"cs_test_fixture"}),false);
  await purchase(confirmed);
  await purchase(confirmed);
  assert.equal(calls.length,1);
  assert.equal(calls[0][0],"Purchase");
  assert.equal(calls[0][1].value,50);
  assert.equal(calls[0][1].currency,"AUD");
  assert.equal(calls[0][1].event_id, "owdh_pay_" + crypto.createHash("sha256").update("owdh:purchase:v1:" + session_id).digest("hex"));
  assert.equal(JSON.stringify(calls).includes(session_id),false);
  assert.equal([...store.keys()].join().includes(session_id),false);
});
