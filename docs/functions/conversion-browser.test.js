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

test("Pixel and Zaraz share one ID per approved action even with delayed consent readiness", async () => {
  const events = {}, storage = new Map(), elements = {}, pixel = [], server = [];
  const shadow = {querySelector:key=>elements[key] ||= {}};
  const document = {readyState:'complete', body:{append(){}}, head:{append(){}},
    querySelectorAll:()=>[], createElement:()=>({attachShadow:()=>shadow}),
    addEventListener:(name,fn)=>events[name]=fn};
  const purpose = {APIReady:false,purposes:{xeBX:{name:{en:'Advertising'}}},
    set(value){this.saved=value;}, get(id){return this.saved[id];}};
  const window = {zaraz:{consent:purpose,track:(...args)=>server.push(args)},
    addEventListener(){}, dispatchEvent(){}, fbq:(...args)=>pixel.push(args)};
  vm.runInNewContext(read("consent.js"), {window,document,crypto:crypto.webcrypto,URLSearchParams,
    CustomEvent:class {},location:{pathname:'/signup.html',search:'',hash:''},
    localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
    setTimeout(){},clearTimeout(){}});
  const tracks=()=>pixel.filter(x=>x[0]==='trackSingle');
  assert.equal(tracks().length,0);
  elements['#reject'].onclick();
  assert.equal(server.length,0);
  elements['#accept'].onclick();
  assert.equal(tracks().length,1);
  assert.equal(server.length,0);
  purpose.APIReady=true;
  events.zarazConsentAPIReady();
  events.zarazConsentAPIReady();
  const id='owdh_reg_'+crypto.randomUUID();
  await window.owdhPrivacy.registration(id);
  await window.owdhPrivacy.registration(id);
  assert.deepEqual(server.map(x=>x[0]),['OWDHPageView','CompleteRegistration']);
  assert.deepEqual(tracks().map(x=>x[2]),['PageView','CompleteRegistration']);
  assert.deepEqual(tracks().map(x=>x[4].eventID),server.map(x=>x[1].event_id));
  assert.equal(new Set(server.map(x=>x[1].event_id)).size,2);
  assert.equal(server[0][1].external_id,server[1][1].external_id);
  assert.deepEqual(Object.keys(server[1][1]).sort(),['event_id','external_id','registration_type']);
  elements['#reject'].onclick();
  assert.equal(purpose.saved.xeBX,false);
  assert.equal(storage.has("owdh:ads:v1"),false);
  await window.owdhPrivacy.registration('owdh_reg_'+crypto.randomUUID());
  assert.equal(server.length,2);
  assert.equal(tracks().length,2);
});
