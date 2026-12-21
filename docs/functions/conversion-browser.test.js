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
  const email = 'vendor@example.test', uid = 'demo';
  const fb = {auth:{currentUser:{uid}},doc:(_,name)=>name};
  let changes = {};
  fb.getDocFromServer = async name => ({
    id:uid, exists:()=>true, metadata:{fromCache:false,hasPendingWrites:false},
    data:()=>({email,role:'vendor',businessName:'Sample',primaryCategory:'Photo'}),
    ...changes[name]
  });
  const run = (fresh=true,invite=false)=>context.reportNewVendor(fresh,invite,fb,uid,email);
  await run();
  context.window.owdhPrivacy.allowed = key=>key==="advertising";
  await run(false);
  await run(true,true);
  state.role='couple'; await run(); state.role='vendor';
  for (const error of [{exists:()=>false},{id:'wrong'}, {metadata:{fromCache:true}},
    {metadata:{hasPendingWrites:true}}, {data:()=>({role:'couple',email})},
    {data:()=>({role:'vendor',email:'other@example.test'})}]) {
    for (const key of ['users','vendors']) { changes={[key]:error}; await run(); }
  }
  changes={};
  fb.auth.currentUser=null; await run(); fb.auth.currentUser={uid};
  const lookup=fb.getDocFromServer;
  fb.getDocFromServer=async()=>{ throw Error('offline'); }; await run(); fb.getDocFromServer=lookup;
  assert.equal(calls.length,0);
  await Promise.all([run(),run()]);
  await run();
  assert.equal(calls.length,1);
  assert.match(calls[0], /^owdh_reg_[a-f0-9-]{36}$/);
  assert.match(signup, /const createdVendor = await retryOnce[^\n]+vendors[^\n]+\n\s+await retryOnce[^\n]+ensureRegistrationCategories[^\n]+\n\s+await reportNewVendor\(createdVendor, hasFoundingInvite, fb, uid, email\)/);
  assert.equal(signup.match(/owdhPrivacy\.registration\(/g).length,1);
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
