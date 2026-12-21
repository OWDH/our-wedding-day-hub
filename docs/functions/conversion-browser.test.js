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
  const context = { state, window: { owdhPrivacy: { allowed: () => false, registration: id => calls.push(id) } },
    crypto: crypto.webcrypto, setTimeout, clearTimeout };
  vm.runInNewContext(signup.slice(signup.indexOf("  function withTimeout"), signup.indexOf("  window.handleSignup =")), context);
  await context.reportNewVendor(true, false);
  assert.equal(calls.length, 0);
  context.window.owdhPrivacy.allowed = key => key === "advertising";
  await context.reportNewVendor(false, false);
  await context.reportNewVendor(true, true);
  state.role = "couple";
  await context.reportNewVendor(true, false);
  assert.equal(calls.length, 0);
  state.role = "vendor";
  await context.reportNewVendor(true, false);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^owdh_reg_[a-f0-9-]{36}$/);
  assert.match(signup, /const createdVendor = await retryOnce[^\n]+vendors[^\n]+\n\s+await retryOnce[^\n]+ensureRegistrationCategories[^\n]+\n\s+await reportNewVendor\(createdVendor, hasFoundingInvite\)/);
  assert.equal(signup.match(/owdhPrivacy\.registration\(/g).length, 1);
  context.window.owdhPrivacy.registration = async () => { throw new Error("blocked"); };
  await context.reportNewVendor(true, false);
  context.window.owdhPrivacy = undefined;
  await context.reportNewVendor(true, false);
});

test("reloading the confirmation page cannot emit revenue", () => {
  assert.doesNotMatch(success, /fbq\(|zaraz\.track|trackVerifiedPurchase/);
  assert.match(success, /await confirmWithStripe\(user\)/);
});
test("checkout needs the server switch, site permission and a separate explicit choice", () => {
  const wall = read("payment-required.html");
  assert.match(wall, /const share = permitted\(\) && !adChoice.hidden && consent.checked/);
  assert.match(wall, /share && \{ measurement: "vendor-meta-checkout-v1" \}/);
  assert.match(wall, /refreshChoice\(true\)/);
  assert.match(wall, /withdraw-vendor-measurement/);
});
test("all visitor pages expose choices and have no eager advertising tags", () => {
  const files = fs.readdirSync(__dirname+"/..").filter(x=>/\.html$/.test(x) && !x.startsWith("admin"));
  for (const file of files) {
    const html = read(file);
    assert.equal((html.match(/src="consent\.js/g)||[]).length,1,file);
    assert.match(html,/data-privacy-settings/,file);
    assert.doesNotMatch(html,/adsbygoogle\.js|fbevents\.js|zaraz\.track|fbq\(/,file);
  }
});
