(() => {
  'use strict';
  if (window.owdhPrivacy) return;
  const key = 'owdh:privacy:v1';
  const version = '2026-12-21';
  const lifetime = 180 * 86400000;
  const page = location.pathname.split('/').pop() || 'index.html';
  const adsense = document.currentScript?.dataset.publisher;
  const pixel = '27805407655781132';
  function read() {
    try {
      const x = JSON.parse(localStorage.getItem(key));
      if (x?.version === version && typeof x.analytics === 'boolean' &&
          typeof x.advertising === 'boolean' && Number.isSafeInteger(x.at) &&
          x.at <= Date.now() && Date.now() - x.at < lifetime) return x;
    } catch (_) {}
    return null;
  }
  let choice = read(), loaded = false, timeout;
  const allowed = purpose => Boolean(choice && Date.now() >= choice.at &&
    Date.now() - choice.at < lifetime && ['advertising','analytics'].includes(purpose) && choice[purpose] === true);
  const root = document.createElement('div');
  root.id = 'owdh-privacy';
  const shadow = root.attachShadow({mode:'open'});
  shadow.innerHTML = `
  <style>
    :host{all:initial;display:block} *{box-sizing:border-box}
    .panel,dialog{font:14px/1.5 "Plus Jakarta Sans",Arial,sans-serif;color:#27231e;background:#fffdfa;
      border:1px solid #dbd0c1;border-radius:14px;box-shadow:0 10px 45px #261c152b;padding:22px;
      text-align:left;max-height:88vh;max-height:88dvh;overflow:auto}
    .panel{position:fixed;bottom:max(14px,env(safe-area-inset-bottom));left:50%;transform:translateX(-50%);
      width:min(870px,calc(100% - 28px));z-index:2147483645}
    dialog{margin:auto;width:min(490px,calc(100% - 26px))}
    dialog::backdrop{background:#201c1880}
    h2{font:600 26px/1.15 "Cormorant Garamond",Georgia,serif;margin:0 0 8px}
    p{margin:0 0 12px}a{color:#59422c;text-decoration:underline}
    .actions{display:flex;gap:8px;flex-wrap:wrap}
    button{cursor:pointer;min-height:42px;font-size:13px;line-height:1.25;font-family:inherit;font-weight:600;
      background:transparent;border:1px solid #554638;border-radius:6px;padding:10px 16px;color:#30261e}
    button.primary{background:#28241f;color:white;border-color:#28241f}
    button:hover{box-shadow:inset 0 0 0 2px #b3997e}
    :focus-visible{outline:3px solid #926132;outline-offset:3px}
    label{display:flex;align-items:start;gap:12px;margin:15px 0;cursor:pointer}
    input{flex:none;accent-color:#453728;width:19px;height:19px;margin:2px 0}
    strong{display:block} [hidden]{display:none!important}
    @media(max-width:540px){.panel,dialog{padding:16px;font-size:13px}h2{font-size:23px}
      .actions button{flex:1 1 auto;padding:10px 9px}.actions button:last-child:nth-child(3){flex-basis:100%}}
  </style>
  <section class="panel" aria-labelledby="notice" hidden>
    <h2 id="notice">Your privacy matters</h2>
    <p>We use essential cookies to keep Our Wedding Day Hub running smoothly. With your permission, we’d also like to use cookies and similar technologies to improve your experience, understand website performance and measure our advertising. You can change your preferences at any time. <a href="/privacy.html">Privacy Policy</a></p>
    <div class="actions"><button type="button" class="primary" id="accept">Accept All</button><button type="button" class="primary" id="reject">Reject Optional</button><button type="button" id="manage">Manage Preferences</button></div>
  </section>
  <dialog aria-labelledby="settings">
    <h2 id="settings">Privacy Settings</h2>
    <p>Choose which optional tools we can use. Your choices won’t affect your account or membership.</p>
    <label><input type="checkbox" checked disabled><span><strong>Essential · Always on</strong>Sign-in, security, payments and remembering your preferences.</span></label>
    <label><input id="analytics" type="checkbox"><span><strong>Analytics</strong>Help us understand how people use the website.</span></label>
    <label><input id="advertising" type="checkbox"><span><strong>Advertising</strong>Allow Meta and Google advertising tools to measure visits and vendor registrations and improve ad relevance. Sharing a paid membership with Meta requires a separate choice at checkout.</span></label>
    <p><a href="/privacy.html">Read our Privacy Policy</a></p>
    <div class="actions"><button id="save" class="primary">Save Preferences</button><button id="cancel">Cancel</button></div>
  </dialog>`;
  const find = s => shadow.querySelector(s);
  const panel = find('.panel'), modal = find('dialog');
  function manage() {
    find('#analytics').checked = allowed('analytics');
    find('#advertising').checked = allowed('advertising');
    if (!modal.open) modal.showModal();
  }
  function clearAdCookies() {
    for (const name of ['_fbp','_fbc','__gads','__gpi','__eoi','_gcl_au']) {
      for (const suffix of ['', '; Domain=ourweddingdayhub.com']) {
        try { document.cookie = name + '=; Max-Age=0; Path=/; SameSite=Lax; Secure' + suffix; } catch (_) {}
      }
    }
  }
  function syncZaraz() {
    try {
      const api = window.zaraz?.consent;
      if (!api?.APIReady) return;
      const choices = {};
      for (const [id, item] of Object.entries(api.purposes || {})) {
        const label = String(item.name || '').trim().toLowerCase();
        choices[id] = (id === 'xeBX' || ['advertising','marketing'].includes(label)) ? allowed('advertising') :
          label === 'analytics' && allowed('analytics');
      }
      if (Object.keys(choices).length) api.set(choices);
      return choices.xeBX === true && api.get('xeBX') === true;
    } catch (_) {}
  }
  function script(src, publisher) {
    const s = document.createElement('script');
    s.async = true; s.src = src; s.referrerPolicy = 'origin';
    if (publisher) s.crossOrigin = 'anonymous';
    document.head.append(s);
  }
  const safeURL = !location.hash && [...new URLSearchParams(location.search)].every(([k,v]) =>
    (k==='tier' && /^(edit|spotlight|feature|icon)$/.test(v)) ||
    (/^(utm_(source|medium|campaign|content|term)|fbclid|v)$/.test(k) && /^[a-zA-Z0-9_. +-]{1,512}$/.test(v)));
  const publicPage = ['index.html','pricing.html','about.html','how-it-works.html','journal.html','categories.html','shop.html','signup.html'].includes(page);
  // Cloudflare's automatic Pageviews action is off. Only these explicit
  // events have matching triggers on the production zone.
  let viewId, sent, visitor;
  function browserId() {
    if (visitor) return visitor;
    try {
      const saved = JSON.parse(localStorage.getItem('owdh:ads:v1'));
      if (saved?.at === choice.at && /^[a-f0-9-]{36}$/.test(saved.id)) return visitor = saved.id;
    } catch (_) {}
    visitor = crypto.randomUUID();
    try { localStorage.setItem('owdh:ads:v1', JSON.stringify({at:choice.at, id:visitor})); } catch (_) {}
    return visitor;
  }
  async function report(name,id,props) {
    if (!allowed('advertising') || !publicPage || !safeURL) return;
    if (!sent) sent = new Set();
    if (!sent.has('pixel:'+id) && typeof window.fbq==='function') {
      sent.add('pixel:'+id);
      try { window.fbq('trackSingle',pixel,name,props,{eventID:id}); } catch (_) {}
    }
    if (sent.has('server:'+id) || typeof window.zaraz?.track!=='function' ||
        !syncZaraz() || !allowed('advertising')) return;
    sent.add('server:'+id);
    // Only an opaque browser identifier. Never pass form or account fields.
    const event = name === 'PageView' ? 'OWDHPageView' : 'CompleteRegistration';
    try { await window.zaraz.track(event,{...props,event_id:id,external_id:browserId()}); } catch (_) {}
  }
  function start() {
    if (!allowed('advertising') || loaded || !safeURL || (!publicPage && !adsense)) return;
    loaded = true;
    if (adsense && !document.querySelector('script[src*="adsbygoogle.js"]')) script('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=' + adsense, true);
    if (!publicPage) return;
    if (!window.fbq) {
      const q = window.fbq = function(){ q.callMethod ? q.callMethod.apply(q, arguments) : q.queue.push(arguments); };
      q.queue = []; q.push = q; q.loaded = true; q.version = '2.0';
      window._fbq = q;
      q('set','autoConfig',false,pixel);
      q('init',pixel);
      script('https://connect.facebook.net/en_US/fbevents.js');
    }
    try { window.fbq('consent','grant'); } catch (_) {}
    viewId = 'owdh_view_'+crypto.randomUUID();
    void report('PageView',viewId,{});
  }
  async function registration(id) {
    if (page !== 'signup.html' || !safeURL || !allowed('advertising') ||
        !/^owdh_reg_[a-f0-9-]{36}$/.test(id)) return;
    start();
    return report('CompleteRegistration',id,{registration_type:'vendor'});
  }
  function apply(next) {
    const hadAds = choice?.advertising === true;
    choice = next;
    clearTimeout(timeout);
    if (choice) timeout = setTimeout(()=>apply(read()),Math.max(1,Math.min(2147483647,choice.at+lifetime-Date.now())));
    panel.hidden = !!choice;
    syncZaraz();
    if (!allowed('advertising')) {
      try { window.fbq?.('consent','revoke'); } catch (_) {}
      viewId = visitor = undefined;
      try { localStorage.removeItem('owdh:ads:v1'); } catch (_) {}
      clearAdCookies();
      if (page==='signup.html' || page==='contact.html') loaded = false;
    }
    window.dispatchEvent(new CustomEvent('owdh:privacy'));
    if (hadAds && !allowed('advertising') && loaded && page!=='signup.html' && page!=='contact.html') {
      location.reload(); return;
    }
    try { start(); } catch (_) {}
  }
  function save(analytics, advertising) {
    const next = {version,at:Date.now(),analytics,advertising};
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch (_) { try { localStorage.removeItem(key); } catch (_) {} }
    if (modal.open) modal.close();
    apply(next);
  }
  find('#accept').onclick=()=>save(true,true);
  find('#reject').onclick=()=>save(false,false);
  find('#manage').onclick=manage;
  find('#cancel').onclick=()=>modal.close();
  find('#save').onclick=()=>save(find('#analytics').checked,find('#advertising').checked);
  window.owdhPrivacy = Object.freeze({allowed, manage, registration});
  document.addEventListener('zarazConsentAPIReady', () => {
    if (viewId && allowed('advertising')) void report('PageView',viewId,{});
    else syncZaraz();
  });
  window.addEventListener('storage', e=>{if (!e.key || e.key===key) apply(read());});
  window.addEventListener('pageshow', e=>{if(e.persisted) apply(read());});
  function mount(){
    document.body.append(root);
    for (const button of document.querySelectorAll('[data-privacy-settings]')) button.addEventListener('click',manage);
    apply(choice);
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',mount,{once:true});
  else mount();
})();