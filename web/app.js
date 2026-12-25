/* GrowUp AI portal front-end: public landing page, sign-in, seller workspace, admin console.
   No inline styles or handlers (the CSP forbids them); every dynamic value goes through e(). */
const root = document.querySelector('#app');
let user = null, page = 'Overview', products = [], orders = [], conversations = [], sim = null, chat = [], health = {};
let botSettings = null, subscription = null, plansCache = null, pendingPlan = null, adminTab = 'pending', adminSelected = null, adminPlanOptions = [], inquiryFilter = 'new', inquiryOpen = null;
// Result of a Facebook login (?facebook=...), read once when the page loads.
let facebookResult = new URLSearchParams(location.search).get('facebook');

// ---------- helpers ----------
const e = x => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => '৳' + (Number(n || 0) / 100).toLocaleString('en-BD');
const short = x => e(String(x).slice(0, 8));
const status = x => `<span class="pill pill-${e(String(x).replace(/[^a-z_]/g, ''))}">${e(String(x).replaceAll('_', ' '))}</span>`;
const date = ms => ms ? new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const daysLeft = ms => Math.max(0, Math.ceil((ms - Date.now()) / 86400000));
const $ = selector => root.querySelector(selector);
const $$ = selector => root.querySelectorAll(selector);

async function api(path, body, method) {
  const response = await fetch(path, method === 'DELETE' ? { method } : body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(json.error || 'Request failed'), { status: response.status, data: json });
  return json;
}
// ---------- "I am human" check (Cloudflare Turnstile), only when the platform turned it on ----------
let captchaKey = null, turnstileLoading = null;
const NO_CAPTCHA = { on: false, token: () => '', reset() {} };
function loadTurnstile() {
  turnstileLoading = turnstileLoading || new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error('no turnstile')));
    script.onerror = () => { turnstileLoading = null; script.remove(); reject(new Error('blocked')); };
    document.head.append(script);
  });
  return turnstileLoading;
}
/** Shows the check inside `box` (if it is turned on). Returns { on, token(), reset() }. */
async function mountCaptcha(box) {
  if (captchaKey === null) captchaKey = (await api('/public/captcha').catch(() => ({}))).site_key || '';
  if (!captchaKey || !box) return NO_CAPTCHA;
  try {
    const turnstile = await loadTurnstile();
    if (!box.isConnected) return NO_CAPTCHA; // the visitor already left this screen
    const id = turnstile.render(box, { sitekey: captchaKey, theme: 'light' });
    return { on: true, token: () => turnstile.getResponse(id) || '', reset: () => turnstile.reset(id) };
  } catch {
    box.textContent = 'The "I am human" check could not load. Check your internet connection, turn off any blocker for this site, and reload the page.';
    box.classList.add('formerror');
    return { on: true, token: () => '', reset() {} };
  }
}
/** The token to send, or null (with a message shown) when the visitor has not finished the check yet. */
async function captchaToken(pending, errorBox) {
  const c = await pending;
  const token = c.token();
  if (c.on && !token) { errorBox.textContent = 'Please complete the "I am human" check first.'; return null; }
  return token;
}

// ---------- browser history: each screen has its own address (?view=...) ----------
const slug = name => name.toLowerCase().replaceAll(' ', '-');
const viewFromUrl = () => new URLSearchParams(location.search).get('view') || '';
let replaceNext = true; // the first screen (and redirects) replace the current entry instead of adding one
/** Records the screen in the address bar; a new address becomes a new Back/Forward step. */
function remember(view) {
  const url = view ? `/?view=${encodeURIComponent(view)}` : '/';
  if (location.pathname + location.search !== url) history[replaceNext ? 'replaceState' : 'pushState'](null, '', url);
  replaceNext = false;
}
const workspacePages = () => (user?.role === 'admin' ? adminNav : sellerNav);
const pageFromUrl = () => workspacePages().find(name => slug(name) === viewFromUrl()) || 'Overview';
/** Shows the screen named in the address bar (used on Back/Forward). */
function showFromUrl() {
  const view = viewFromUrl();
  if (!user) {
    if (view === 'login' || view === 'register') auth(view === 'register');
    else if (view === 'forgot') forgotPassword();
    else landing();
    return;
  }
  page = pageFromUrl();
  render();
}
window.addEventListener('popstate', () => {
  // A same-page anchor (#pricing) only scrolls; it is not a new screen.
  const view = viewFromUrl();
  if (view === shownView) return;
  replaceNext = true;
  showFromUrl();
});
let shownView = null;

function toast(text) {
  const node = document.querySelector('#toast');
  node.textContent = text; node.classList.add('show');
  clearTimeout(window.toastTimer); window.toastTimer = setTimeout(() => node.classList.remove('show'), 4000);
}
const store = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode: ignore */ } },
};

// ---------- public landing page (English / Bangla) ----------
let lang = store.get('growup-lang') === 'bn' ? 'bn' : 'en';
const T = {
  en: {
    features: 'Features', how: 'How it works', pricing: 'Pricing', faq: 'FAQ', contact: 'Contact',
    contactTitle: 'Ask us anything', contactText: 'Send us a message and we will reply by email.', fName: 'Name', fEmail: 'Email', fMessage: 'Message',
    fSend: 'Send message', fSent: 'Thank you! We received your message and will reply by email.', fEmailUs: 'Or email us at', signIn: 'Sign in', startFree: 'Start free', switchLang: 'বাংলা',
    eyebrow: 'For Facebook & Messenger sellers in Bangladesh',
    heroTitle: 'Answer every customer in seconds, even at 2 AM.',
    heroText: 'GrowUp AI replies to price, stock and product questions in Bangla, English and Banglish using your own catalogue, collects cash-on-delivery orders, and hands tricky chats to you.',
    heroCta: 'Start free, no card needed', heroSecondary: 'See pricing',
    trust: ['Never invents prices', 'Bangla · English · Banglish', 'You approve every order'],
    demoCustomer: 'kalo tshirt M size ache? dam koto?',
    demoBot: 'Ji, amader kalo cotton T-shirt M size ache!\nTSHIRT-BLK-M | Black / M | ৳650\nOrder korte likhun: /buy TSHIRT-BLK-M 1',
    featuresTitle: 'Everything a small online shop needs',
    featureList: [
      ['▦', 'Your catalogue, your facts', 'Add products one by one or import a CSV. Prices and stock always come from your list.'],
      ['✦', 'AI replies in your customers’ language', 'Claude answers product questions in Bangla, English or Banglish, and only about items you sell.'],
      ['▤', 'Orders in one dashboard', 'The bot collects name, phone and address for COD orders. You accept or reject with one click.'],
      ['◉', 'Human handoff', 'When the bot is unsure, it pauses and passes the chat to you. Nothing embarrassing is sent.'],
    ],
    howTitle: 'Live in three steps',
    steps: [['Create your free account', 'Takes under a minute. No card needed.'], ['Add your products', 'Type them in or import a CSV file.'], ['Connect & test', 'Try the bot in the playground, then connect your Messenger page.']],
    pricingTitle: 'Simple monthly pricing', pricingText: 'Catalogue replies are always unlimited. Plans differ in AI-written replies. Pay with bKash or Nagad.',
    perMonth: '/month', days: 'days', from: 'From', aiReplies: 'AI replies / month', popular: 'Most popular', free: 'Free', choose: 'Choose', getStarted: 'Get started',
    faqTitle: 'Questions sellers ask',
    faqs: [
      ['Do I need technical skills?', 'No. If you can use Facebook, you can set up GrowUp AI. Add products, then test the bot in the playground.'],
      ['Can the bot give a wrong price?', 'No. The AI is not allowed to write prices; the exact price and stock are always added from your product list.'],
      ['How do I pay for a plan?', 'Send the plan amount by bKash or Nagad, then enter your transaction ID (TrxID) on the Subscription page. Your plan starts once it is verified.'],
      ['What happens when my plan ends?', 'Your shop moves to the Free plan. The bot keeps answering from your catalogue; it never goes offline.'],
      ['Is my customers’ data safe?', 'Customer details and messages are stored encrypted, and phone numbers or addresses are never sent to the AI.'],
    ],
    footer: year => `Copyright © ${year} GrowUp AI. All rights reserved.`,
  },
  bn: {
    features: 'ফিচার', how: 'যেভাবে কাজ করে', pricing: 'মূল্য', faq: 'প্রশ্নোত্তর', contact: 'যোগাযোগ',
    contactTitle: 'আমাদের জিজ্ঞেস করুন', contactText: 'মেসেজ পাঠান, আমরা ইমেইলে উত্তর দেব।', fName: 'নাম', fEmail: 'ইমেইল', fMessage: 'মেসেজ',
    fSend: 'মেসেজ পাঠান', fSent: 'ধন্যবাদ! আপনার মেসেজ পেয়েছি, ইমেইলে উত্তর দেব।', fEmailUs: 'অথবা ইমেইল করুন:', signIn: 'সাইন ইন', startFree: 'ফ্রি শুরু করুন', switchLang: 'English',
    eyebrow: 'বাংলাদেশের ফেসবুক ও মেসেঞ্জার বিক্রেতাদের জন্য',
    heroTitle: 'রাত ২টাতেও প্রতিটি কাস্টমারকে কয়েক সেকেন্ডে উত্তর দিন।',
    heroText: 'GrowUp AI আপনার নিজের পণ্য তালিকা থেকে বাংলা, ইংরেজি ও বাংলিশে দাম, স্টক ও পণ্যের প্রশ্নের উত্তর দেয়, ক্যাশ অন ডেলিভারি অর্ডার নেয় এবং কঠিন প্রশ্ন আপনার কাছে পাঠায়।',
    heroCta: 'ফ্রি শুরু করুন, কার্ড লাগবে না', heroSecondary: 'মূল্য দেখুন',
    trust: ['কখনো ভুল দাম বলে না', 'বাংলা · ইংরেজি · বাংলিশ', 'প্রতিটি অর্ডার আপনি অনুমোদন করেন'],
    demoCustomer: 'কালো টি-শার্ট M সাইজ আছে? দাম কত?',
    demoBot: 'জি, আমাদের কালো কটন টি-শার্ট M সাইজ আছে!\nTSHIRT-BLK-M | Black / M | ৳650\nঅর্ডার করতে লিখুন: /buy TSHIRT-BLK-M 1',
    featuresTitle: 'ছোট অনলাইন দোকানের যা যা দরকার',
    featureList: [
      ['▦', 'আপনার পণ্য, আপনার তথ্য', 'একটি একটি করে পণ্য যোগ করুন অথবা CSV ফাইল ইমপোর্ট করুন। দাম ও স্টক সবসময় আপনার তালিকা থেকে আসে।'],
      ['✦', 'কাস্টমারের ভাষায় AI উত্তর', 'Claude বাংলা, ইংরেজি বা বাংলিশে শুধু আপনার বিক্রি করা পণ্য নিয়ে উত্তর দেয়।'],
      ['▤', 'এক ড্যাশবোর্ডে সব অর্ডার', 'বট COD অর্ডারের জন্য নাম, ফোন ও ঠিকানা নেয়। আপনি এক ক্লিকে গ্রহণ বা বাতিল করেন।'],
      ['◉', 'মানুষের কাছে হস্তান্তর', 'বট নিশ্চিত না হলে থেমে যায় এবং কথোপকথন আপনার কাছে পাঠায়।'],
    ],
    howTitle: 'তিন ধাপে চালু করুন',
    steps: [['ফ্রি অ্যাকাউন্ট খুলুন', 'এক মিনিটের কম সময় লাগে। কার্ড লাগবে না।'], ['পণ্য যোগ করুন', 'নিজে লিখুন অথবা CSV ফাইল ইমপোর্ট করুন।'], ['যুক্ত করুন ও পরীক্ষা করুন', 'প্লেগ্রাউন্ডে বট পরীক্ষা করুন, তারপর মেসেঞ্জার পেজ যুক্ত করুন।']],
    pricingTitle: 'সহজ মাসিক মূল্য', pricingText: 'ক্যাটালগ থেকে উত্তর সবসময় সীমাহীন। প্ল্যানভেদে AI উত্তরের সংখ্যা আলাদা। বিকাশ বা নগদে পেমেন্ট করুন।',
    perMonth: '/মাস', days: 'দিন', from: 'শুরু', aiReplies: 'AI রিপ্লাই / মাস', popular: 'সবচেয়ে জনপ্রিয়', free: 'ফ্রি', choose: 'বেছে নিন', getStarted: 'শুরু করুন',
    faqTitle: 'বিক্রেতাদের সাধারণ প্রশ্ন',
    faqs: [
      ['টেকনিক্যাল জ্ঞান লাগবে?', 'না। ফেসবুক চালাতে পারলেই GrowUp AI সেটআপ করতে পারবেন। পণ্য যোগ করে প্লেগ্রাউন্ডে বট পরীক্ষা করুন।'],
      ['বট কি ভুল দাম বলতে পারে?', 'না। AI-কে দাম লিখতে দেওয়া হয় না; সঠিক দাম ও স্টক সবসময় আপনার পণ্য তালিকা থেকে যোগ হয়।'],
      ['প্ল্যানের পেমেন্ট কীভাবে করব?', 'বিকাশ বা নগদে প্ল্যানের টাকা পাঠান, তারপর সাবস্ক্রিপশন পেজে ট্রানজেকশন আইডি (TrxID) দিন। যাচাইয়ের পর প্ল্যান চালু হবে।'],
      ['প্ল্যান শেষ হলে কী হবে?', 'আপনার দোকান ফ্রি প্ল্যানে চলে যাবে। বট ক্যাটালগ থেকে উত্তর দিতেই থাকবে; বন্ধ হবে না।'],
      ['কাস্টমারের তথ্য কি নিরাপদ?', 'কাস্টমারের তথ্য ও বার্তা এনক্রিপ্ট করে রাখা হয়, আর ফোন নম্বর বা ঠিকানা কখনো AI-তে পাঠানো হয় না।'],
    ],
    footer: year => `কপিরাইট © ${year} GrowUp AI. সর্বস্বত্ব সংরক্ষিত।`,
  },
};

const period = (days, t) => days === 30 ? t.perMonth : ` / ${days} ${t.days}`;
function planCards(plans, t, buttonFor) {
  return plans.map(plan => {
    const next = plan.next_change;
    const nextLine = next && (next.price_minor !== plan.price_minor || next.days !== plan.days || next.ai_replies !== plan.ai_replies)
      ? `<p class="nextchange">${e(t.from)} ${date(next.effective_from)}: ${next.price_minor ? `${money(next.price_minor)}${e(period(next.days, t))}` : e(t.free)} · ${next.ai_replies.toLocaleString('en')} ${e(t.aiReplies)}</p>` : '';
    return `<div class="plan ${plan.featured ? 'featured' : ''}">
      ${plan.featured ? `<span class="badge">${e(t.popular)}</span>` : ''}
      <h3>${e(plan.name)}</h3>
      <div class="price">${plan.price_minor ? `${money(plan.price_minor)}<small>${e(period(plan.days, t))}</small>` : e(t.free)}</div>
      ${nextLine}
      <ul>${plan.features.map(feature => `<li>${e(feature)}</li>`).join('')}</ul>
      ${buttonFor(plan)}
    </div>`; }).join('');
}

async function landing() {
  remember(''); shownView = '';
  const t = T[lang];
  document.documentElement.lang = lang;
  root.innerHTML = `<div class="landing">
    <nav class="topnav">
      <div class="brand">GrowUp<b> AI</b></div>
      <div class="navlinks"><a href="#features">${e(t.features)}</a><a href="#how">${e(t.how)}</a><a href="#pricing">${e(t.pricing)}</a><a href="#faq">${e(t.faq)}</a><a href="#contact">${e(t.contact)}</a></div>
      <div class="navactions"><button class="ghost" id="langswitch" lang="${lang === 'en' ? 'bn' : 'en'}">${e(t.switchLang)}</button><button class="secondary" data-auth="login">${e(t.signIn)}</button><button data-auth="register">${e(t.startFree)}</button></div>
    </nav>
    <section class="herosection">
      <div class="herocopy">
        <p class="eyebrow">${e(t.eyebrow)}</p>
        <h1>${e(t.heroTitle)}</h1>
        <p class="lead">${e(t.heroText)}</p>
        <div class="ctarow"><button class="big" data-auth="register">${e(t.heroCta)}</button><a class="textlink" href="#pricing">${e(t.heroSecondary)} →</a></div>
        <ul class="trust">${t.trust.map(item => `<li>✓ ${e(item)}</li>`).join('')}</ul>
      </div>
      <div class="phone" aria-label="Example conversation">
        <div class="phonehead">Messenger · GrowUp Demo Shop</div>
        <div class="bubble customer">${e(t.demoCustomer)}</div>
        <div class="bubble">${e(t.demoBot)}</div>
      </div>
    </section>
    <section id="features" class="section"><h2>${e(t.featuresTitle)}</h2>
      <div class="featuregrid">${t.featureList.map(([icon, title, text]) => `<div class="feature"><span class="icon" aria-hidden="true">${icon}</span><h3>${e(title)}</h3><p>${e(text)}</p></div>`).join('')}</div>
    </section>
    <section id="how" class="section alt"><h2>${e(t.howTitle)}</h2>
      <ol class="steps">${t.steps.map(([title, text], i) => `<li><span class="stepnum">${i + 1}</span><h3>${e(title)}</h3><p>${e(text)}</p></li>`).join('')}</ol>
    </section>
    <section id="pricing" class="section"><h2>${e(t.pricingTitle)}</h2><p class="muted center">${e(t.pricingText)}</p><div class="plangrid" id="plangrid"><div class="empty">…</div></div></section>
    <section id="faq" class="section alt"><h2>${e(t.faqTitle)}</h2>
      <div class="faqlist">${t.faqs.map(([q, a]) => `<details><summary>${e(q)}</summary><p>${e(a)}</p></details>`).join('')}</div>
    </section>
    <section id="contact" class="section"><h2>${e(t.contactTitle)}</h2><p class="muted center">${e(t.contactText)}</p>
      <form id="inquiryform" class="card contactform">
        <div class="formgrid">
          <div><label for="iq-name">${e(t.fName)}</label><input id="iq-name" name="name" required minlength="2" maxlength="80" autocomplete="name"></div>
          <div><label for="iq-email">${e(t.fEmail)}</label><input id="iq-email" name="email" type="email" required maxlength="254" autocomplete="email"></div>
          <div class="full"><label for="iq-message">${e(t.fMessage)}</label><textarea id="iq-message" name="message" required minlength="10" maxlength="2000" rows="5"></textarea></div>
          <div class="hp" aria-hidden="true"><label for="iq-website">Website</label><input id="iq-website" name="website" tabindex="-1" autocomplete="off"></div>
        </div>
        <div class="captcha" id="inquirycaptcha"></div>
        <div id="inquiryerror" class="formerror" role="alert"></div>
        <button id="inquirysend">${e(t.fSend)}</button>
        <p class="muted small" id="contactline"></p>
      </form>
    </section>
    <section class="section final"><h2>${e(t.heroTitle)}</h2><button class="big" data-auth="register">${e(t.heroCta)}</button></section>
    <footer class="footer"><a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a> · <a href="/data-deletion">Data Deletion</a><br>${e(t.footer(new Date().getFullYear()))}</footer>
  </div>`;
  $('#langswitch').onclick = () => { lang = lang === 'en' ? 'bn' : 'en'; store.set('growup-lang', lang); landing(); };
  $$('[data-auth]').forEach(button => { button.onclick = () => auth(button.dataset.auth === 'register'); });
  const inquiryCaptcha = mountCaptcha($('#inquirycaptcha'));
  $('#inquiryform').onsubmit = async ev => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target));
    $('#inquiryerror').textContent = '';
    const captcha = await captchaToken(inquiryCaptcha, $('#inquiryerror'));
    if (captcha === null) return;
    $('#inquirysend').disabled = true;
    try {
      await api('/public/inquiry', { name: f.name, email: f.email, message: f.message, website: f.website || '', captcha });
      ev.target.innerHTML = `<p class="notice">${e(t.fSent)}</p>`;
    } catch (err) { $('#inquiryerror').textContent = err.message; $('#inquirysend').disabled = false; (await inquiryCaptcha).reset(); }
  };
  api('/public/contact').then(({ support_email: email }) => {
    if (email && $('#contactline')) $('#contactline').innerHTML = `${e(t.fEmailUs)} <a href="mailto:${e(email)}">${e(email)}</a>`;
  }).catch(() => {});
  try {
    plansCache = plansCache || (await api('/public/plans')).plans;
    if (!$('#plangrid')) return; // the visitor already left the landing page
    $('#plangrid').innerHTML = planCards(plansCache, t, plan =>
      `<button class="${plan.featured ? '' : 'secondary'}" data-plan="${e(plan.id)}">${e(plan.price_minor ? `${t.choose} ${plan.name}` : t.getStarted)}</button>`);
    $$('[data-plan]').forEach(button => { button.onclick = () => { pendingPlan = button.dataset.plan === 'free' ? null : button.dataset.plan; auth(true); }; });
  } catch { if ($('#plangrid')) $('#plangrid').innerHTML = '<div class="empty">Pricing is unavailable right now.</div>'; }
}

// ---------- sign in / sign up ----------
function auth(register = false, notice = '') {
  remember(register ? 'register' : 'login'); shownView = register ? 'register' : 'login';
  document.documentElement.lang = 'en';
  root.innerHTML = `<div class="auth">
    <section class="pitch"><div class="brand">GrowUp<b> AI</b></div><h1>Turn conversations into customers.</h1>
      <p>Your always-on commerce assistant for Facebook businesses.</p>
      <ol class="pitchsteps"><li>Add your catalogue</li><li>Test the bot in the playground</li><li>Connect your Messenger page</li></ol></section>
    <section class="authform">
      <button class="ghost back" id="home">← Back to home</button>
      <h1>${register ? 'Create your free account' : 'Welcome back'}</h1>
      <p class="muted">${register ? (pendingPlan ? `You chose the ${e(pendingPlan)} plan. You can pay for it right after signing up.` : 'Start on the Free plan. Upgrade any time.') : 'Sign in to your business workspace.'}</p>
      ${notice ? `<p class="notice">${e(notice)}</p>` : ''}
      <div id="formerror" class="formerror" role="alert" aria-live="assertive"></div>
      <form id="login" novalidate>
        ${register ? '<label for="name">Business or Facebook page name</label><input id="name" name="name" required maxlength="100" autocomplete="organization">' : ''}
        <label for="email">Email address</label><input id="email" type="email" name="email" required autocomplete="email">
        <label for="password">Password</label><input id="password" type="password" name="password" minlength="12" maxlength="128" required autocomplete="${register ? 'new-password' : 'current-password'}" aria-describedby="pwhint">
        <div class="pwrow"><small id="pwhint">At least 12 characters.</small><label class="inline"><input type="checkbox" id="showpw"> Show password</label></div>
        ${register ? '' : '<p class="right"><button type="button" class="link" id="forgot">Forgot password?</button></p>'}
        ${register ? '<div class="captcha" id="authcaptcha"></div>' : ''}
        <button id="submit">${register ? 'Create account' : 'Sign in'}</button>
      </form>
      <p class="muted center">${register ? 'Already have an account?' : 'New seller?'} <button class="link" id="switch">${register ? 'Sign in' : 'Create a free account'}</button></p>

    </section></div>`;
  $('#home').onclick = landing;
  $('#switch').onclick = () => auth(!register);
  if (!register) $('#forgot').onclick = () => forgotPassword($('#email').value.trim());
  $('#showpw').onchange = ev => { $('#password').type = ev.target.checked ? 'text' : 'password'; };
  const authCaptcha = register ? mountCaptcha($('#authcaptcha')) : Promise.resolve(NO_CAPTCHA);
  $('#login').onsubmit = async ev => {
    ev.preventDefault();
    const data = Object.fromEntries(new FormData(ev.target));
    const error = $('#formerror');
    error.textContent = '';
    if (register && !String(data.name || '').trim()) { error.textContent = 'Enter your business name.'; return; }
    if (!/^\S+@\S+\.\S+$/.test(data.email)) { error.textContent = 'Enter a valid email address.'; return; }
    if (String(data.password).length < 12) { error.textContent = 'Password must be at least 12 characters.'; return; }
    const captcha = await captchaToken(authCaptcha, error);
    if (captcha === null) return;
    if (register) data.captcha = captcha;
    $('#submit').disabled = true;
    try {
      user = await api('/auth/' + (register ? 'register' : 'login'), data);
      page = user.role === 'admin' ? 'Overview' : (register && pendingPlan ? 'Subscription' : 'Overview');
      await load();
    } catch (err) {
      error.textContent = err.message;
      $('#submit').disabled = false;
      (await authCaptcha).reset();
    }
  };
  $(register ? '#name' : '#email').focus();
}

// ---------- forgot password: email -> 6-digit code -> new password ----------
function forgotPassword(prefill = '') {
  remember('forgot'); shownView = 'forgot';
  document.documentElement.lang = 'en';
  let email = prefill, token = '';
  const frame = inner => {
    root.innerHTML = `<div class="auth">
      <section class="pitch"><div class="brand">GrowUp<b> AI</b></div><h1>Reset your password.</h1>
        <p>We email you a 6-digit code. Enter it here, then choose a new password.</p></section>
      <section class="authform"><button class="ghost back" id="toLogin">← Back to sign in</button>${inner}</section></div>`;
    $('#toLogin').onclick = () => auth(false);
  };
  const busy = (button, on) => { const b = $(button); if (b) b.disabled = on; };

  const askEmail = (error = '') => {
    frame(`<h1>Forgot password</h1><p class="muted">Enter the full email address you use to sign in.</p>
      <div id="formerror" class="formerror" role="alert" aria-live="assertive">${e(error)}</div>
      <form id="fp1" novalidate><label for="fpemail">Email address</label><input id="fpemail" type="email" name="email" required autocomplete="email" value="${e(email)}">
      <div class="captcha" id="fpcaptcha"></div>
      <button id="fpsend">Send code</button></form>`);
    const fpCaptcha = mountCaptcha($('#fpcaptcha'));
    $('#fp1').onsubmit = async ev => {
      ev.preventDefault();
      email = $('#fpemail').value.trim().toLowerCase();
      $('#formerror').textContent = '';
      if (!/^\S+@\S+\.\S+$/.test(email)) { $('#formerror').textContent = 'Enter your full email address.'; return; }
      const captcha = await captchaToken(fpCaptcha, $('#formerror'));
      if (captcha === null) return;
      busy('#fpsend', true);
      try { const r = await api('/auth/forgot', { email, captcha }); askCode(r.message); }
      catch (err) { $('#formerror').textContent = err.message; busy('#fpsend', false); (await fpCaptcha).reset(); }
    };
    $('#fpemail').focus();
  };

  const askCode = (message, error = '') => {
    frame(`<h1>Enter the code</h1><p class="notice">${e(message)}</p><p class="muted">Sent to <strong>${e(email)}</strong>. Check your spam folder too.</p>
      <div id="formerror" class="formerror" role="alert" aria-live="assertive">${e(error)}</div>
      <form id="fp2" novalidate><label for="fpcode">6-digit code</label>
      <input id="fpcode" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" placeholder="123456" required>
      <button id="fpverify">Confirm code</button></form>
      <p class="muted center">No email? <button class="link" id="fpresend">Send a new code</button> · <button class="link" id="fpother">Use another email</button></p>`);
    $('#fp2').onsubmit = async ev => {
      ev.preventDefault();
      const code = $('#fpcode').value.replace(/\s+/g, '');
      if (!/^\d{6}$/.test(code)) { $('#formerror').textContent = 'Enter the 6-digit code from the email.'; return; }
      busy('#fpverify', true);
      try { token = (await api('/auth/forgot/verify', { email, code })).reset_token; askPassword(); }
      catch (err) { $('#formerror').textContent = err.message; busy('#fpverify', false); }
    };
    $('#fpresend').onclick = async () => {
      // With the "I am human" check on, a new code is asked for from the email screen, where the check is.
      if ((await mountCaptcha(null), captchaKey)) return askEmail();
      try { const r = await api('/auth/forgot', { email }); askCode(r.message); toast('If the email has an account, a new code is on its way. You can ask again after a minute.'); }
      catch (err) { $('#formerror').textContent = err.message; }
    };
    $('#fpother').onclick = () => askEmail();
    $('#fpcode').focus();
  };

  const askPassword = () => {
    frame(`<h1>Create a new password</h1><p class="muted">For <strong>${e(email)}</strong>. Every device signed in to this account will be signed out.</p>
      <div id="formerror" class="formerror" role="alert" aria-live="assertive"></div>
      <form id="fp3" novalidate>
        <label for="fpnew">New password</label><input id="fpnew" type="password" minlength="12" maxlength="128" required autocomplete="new-password" aria-describedby="fphint">
        <label for="fprepeat">Repeat new password</label><input id="fprepeat" type="password" minlength="12" maxlength="128" required autocomplete="new-password">
        <div class="pwrow"><small id="fphint">At least 12 characters.</small><label class="inline"><input type="checkbox" id="fpshow"> Show password</label></div>
        <button id="fpsave">Save new password</button></form>`);
    $('#fpshow').onchange = ev => { for (const id of ['#fpnew', '#fprepeat']) $(id).type = ev.target.checked ? 'text' : 'password'; };
    $('#fp3').onsubmit = async ev => {
      ev.preventDefault();
      const next = $('#fpnew').value, error = $('#formerror');
      if (next.length < 12) { error.textContent = 'Password must be at least 12 characters.'; return; }
      if (next !== $('#fprepeat').value) { error.textContent = 'The two passwords are not the same.'; return; }
      busy('#fpsave', true);
      try {
        await api('/auth/forgot/reset', { email, reset_token: token, new_password: next });
        auth(false, 'Your password has been changed. Sign in with your new password.');
        $('#email').value = email; $('#password').focus();
      } catch (err) { error.textContent = err.message; busy('#fpsave', false); }
    };
    $('#fpnew').focus();
  };
  askEmail();
}

// ---------- seller workspace ----------
const sellerNav = ['Overview', 'Products', 'Offers', 'Orders', 'Customers', 'Live inbox', 'Bot playground', 'Bot replies', 'Channels', 'AI settings', 'Subscription', 'Settings'];
const adminNav = ['Overview', 'Sellers', 'Plans', 'Payments', 'Payment methods', 'Messenger', 'AI providers', 'Inquiries', 'Settings'];
const icons = { Overview: '◫', Products: '▦', Offers: '%', Orders: '▤', Customers: '♙', 'Live inbox': '◉', 'Bot playground': '✦', 'Bot replies': '✎', Channels: '↗', 'AI settings': '✧', Subscription: '◇', Settings: '⚙', Sellers: '♙', Payments: '৳', 'Payment methods': '▣', Messenger: '✉', 'AI providers': '✧', Plans: '◇', Inquiries: '✆' };

// ---------- automatic replies: one switch for the whole shop ----------
const botOffBanner = () => (user?.role === 'seller' && botSettings?.bot_enabled === false
  ? '<div class="notice warn botoff" role="status"><strong>Bot replies are off.</strong> Customers get no automatic replies; their messages still arrive in Live inbox. <button class="link" id="boton">Turn bot replies on</button></div>' : '');
async function setBotEnabled(on) {
  if (!on && !confirm('Turn off all automatic replies? Customers will get no reply from the bot (AI or rule-based) until you turn it on again. Their messages still arrive in Live inbox.')) return;
  try { botSettings = await api('/portal/ai', { bot_enabled: on }); toast(on ? 'Bot replies are on' : 'Bot replies are off'); render(); }
  catch (err) { toast(err.message); }
}

function shell(content) {
  const sub = subscription?.subscription;
  const planLine = user.role === 'seller' && sub
    ? `<div class="planmini"><strong>${e((sub.plan_name || sub.effective_plan).toUpperCase())} plan</strong><br><small>AI replies ${sub.ai_used}/${sub.ai_limit}</small><progress max="${sub.ai_limit}" value="${sub.ai_used}"></progress></div>`
    : '<div class="planmini"><small>LOCAL WORKSPACE · V1 MVP</small></div>';
  root.innerHTML = `<div class="shell"><aside><div class="brand">GrowUp<b> AI</b></div>
    ${(user.role === 'admin' ? adminNav : sellerNav).map(name => `<button class="nav ${name === page ? 'active' : ''}" data-nav="${e(name)}" ${name === page ? 'aria-current="page"' : ''}><span aria-hidden="true">${icons[name]}</span> ${e(name)}</button>`).join('')}
    <div class="sidebottom">${planLine}</div></aside>
    <main><header><strong>${e(user.name)} / ${e(page)}</strong><div class="row"><span class="pill">${e(user.role)}</span><button class="secondary" id="logout">Sign out</button></div></header>
    <section class="content">${botOffBanner()}${content}</section></main></div>`;
  $$('[data-nav]').forEach(button => { button.onclick = () => { page = button.dataset.nav; render(); }; });
  if ($('#boton')) $('#boton').onclick = () => setBotEnabled(true);
  const active = $('.nav.active'), menu = $('aside');
  if (active && menu.scrollWidth > menu.clientWidth) menu.scrollLeft = active.offsetLeft - (menu.clientWidth - active.offsetWidth) / 2;
  $('#logout').onclick = async () => {
    await api('/auth/logout', {}).catch(() => {});
    user = null; sim = null; chat = []; subscription = null; landing();
  };
}
const heading = (title, text) => `<h1>${title}</h1><p class="muted">${text}</p>`;
const labelCells = (heads, row) => { let i = 0; return row.replace(/<td\b/g, () => `<td data-label="${heads[i++] ?? ''}"`); };
const table = (heads, rows) => `<div class="tablewrap"><table><thead><tr>${heads.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map(r => labelCells(heads, r)).join('')}</tbody></table>${rows.length ? '' : '<div class="empty">Nothing here yet.</div>'}</div>`;
const metric = (label, value) => `<div class="card"><small>${label}</small><div class="metric">${value}</div></div>`;

async function load() {
  if (user.role === 'admin') { render(); return; }
  try {
    const [p, o, c, h, s, b] = await Promise.all([api('/api/products'), api('/api/orders'), api('/api/conversations'), api('/portal/health'), api('/portal/subscription'), api('/portal/ai')]);
    products = p.products; orders = o.orders; conversations = c.conversations; health = h; subscription = s; botSettings = b;
    render();
  } catch (err) {
    if (err.status === 401 || err.status === 403) { user = null; auth(false); setTimeout(() => { const node = document.querySelector('#formerror'); if (node) node.textContent = err.message; }); return; }
    toast(err.message);
  }
}

function render() {
  if (shownView !== slug(page)) window.scrollTo(0, 0); // a new screen starts at the top; a refresh keeps the place
  remember(slug(page)); shownView = slug(page);
  if (user.role === 'admin') { adminRender(); return; }
  const confirmed = orders.filter(o => o.status === 'confirmed');
  const pending = orders.filter(o => o.status === 'pending_seller_confirmation');
  if (page === 'Overview') {
    const sub = subscription.subscription;
    const quotaWarning = sub.ai_remaining === 0
      ? `<div class="notice warn">You have used all ${sub.ai_limit} AI replies this month. Customers still get catalogue replies. <button class="link" data-goto="Subscription">Upgrade your plan</button></div>` : '';
    shell(heading('Business overview', 'Your shop at a glance. Refresh the page for the latest numbers.') + quotaWarning +
      `<div class="hero"><h2>Welcome, ${e(user.name)}</h2><p>${botSettings?.bot_enabled === false ? 'Your assistant is paused: turn bot replies on when you want it to answer customers again.' : 'Your assistant is ready. Start a test conversation and watch orders appear here.'}</p><button id="start" class="secondary">Open bot playground →</button></div>
      <div class="grid">${metric('Confirmed order value', money(confirmed.reduce((sum, o) => sum + o.total_minor, 0)))}${metric('Pending orders', pending.length)}${metric('Conversations', conversations.length)}${metric('Product variants', products.length)}</div>
      <div class="two"><div class="card"><h2>Order distribution</h2>${['pending_seller_confirmation', 'confirmed', 'rejected'].map(s => { const n = orders.filter(o => o.status === s).length; return `<p>${e(s.replaceAll('_', ' '))} · ${n}</p><progress max="${Math.max(1, orders.length)}" value="${n}"></progress>`; }).join('')}</div>
      <div class="card"><h2>Inventory health</h2>${products.map(p => `<p>${e(p.name)} · ${e(p.variant)} <strong>${p.stock}</strong></p><progress max="${Math.max(1, ...products.map(x => x.stock))}" value="${p.stock}"></progress>`).join('') || 'Add your first product.'}</div></div>`);
    $('#start').onclick = () => { page = 'Bot playground'; render(); };
    $$('[data-goto]').forEach(b => { b.onclick = () => { page = b.dataset.goto; render(); }; });
    return;
  }
  if (page === 'Products') {
    shell(heading('Product catalogue', 'The facts your bot uses to answer customers.') +
      `<div class="card"><div class="row"><h2>Inventory</h2><input class="search" id="search" placeholder="Search products" aria-label="Search products">
      <div class="row"><button class="secondary" id="importcsv">Import CSV</button><input type="file" id="csvfile" accept=".csv,text/csv" hidden><button id="add">+ Add product</button></div></div>
      <p class="muted">CSV columns: sku, name (or Product), variant, price, stock, and optionally keywords (separated by ;) and status (Available or Unavailable). Price in BDT, e.g. 650 or ৳1,850. Other columns such as Image are ignored. See docs/sample-products.csv.</p>
      <div id="csvresult"></div><div id="rows"></div></div><div id="editor"></div>`);
    const rows = () => {
      const q = $('#search').value.toLowerCase();
      $('#rows').innerHTML = table(['', 'Product', 'SKU', 'Variant', 'Price', 'Stock', 'Status', ''], products.filter(p => JSON.stringify(p).toLowerCase().includes(q)).map(p =>
        `<tr><td>${thumb(p)}</td><td><strong>${e(p.name)}</strong></td><td>${e(p.sku)}</td><td>${e(p.variant)}</td><td>${money(p.price_minor)}</td><td>${p.stock}</td><td>${status(p.available ? 'available' : 'unavailable')}</td>
        <td class="actions"><button class="secondary" data-edit="${e(p.sku)}">Edit</button><button class="secondary" data-avail="${e(p.sku)}">${p.available ? 'Mark unavailable' : 'Mark available'}</button><button class="danger" data-delete="${e(p.sku)}">Delete</button></td></tr>`));
      $$('[data-edit]').forEach(b => { b.onclick = () => edit(products.find(p => p.sku === b.dataset.edit)); });
      $$('[data-avail]').forEach(b => { b.onclick = async () => {
        const p = products.find(x => x.sku === b.dataset.avail);
        try {
          await api(`/api/products/${encodeURIComponent(p.sku)}/availability`, { available: !p.available });
          await load(); toast(p.available ? `${p.sku} is now unavailable. The bot will tell customers it is not available.` : `${p.sku} is available again`);
        } catch (err) { toast(err.message); }
      }; });
      $$('[data-delete]').forEach(b => { b.onclick = async () => {
        if (!confirm(`Delete ${b.dataset.delete}? The bot will stop offering it. This cannot be undone.`)) return;
        try { await api(`/api/products/${encodeURIComponent(b.dataset.delete)}`, undefined, 'DELETE'); $('#editor').innerHTML = ''; await load(); toast('Product deleted'); }
        catch (err) { toast(err.message); }
      }; });
    };
    $('#search').oninput = rows;
    $('#add').onclick = () => edit({});
    $('#importcsv').onclick = () => $('#csvfile').click();
    $('#csvfile').onchange = ev => importCsv(ev.target);
    rows();
    return;
  }
  if (page === 'Orders') {
    shell(heading('Orders', 'Review requests before committing stock.') + `<div class="card">${table(['Reference', 'Customer', 'Product', 'Total', 'Status', 'Actions'], orders.map(o =>
      `<tr><td>${short(o.id)}</td><td>${e(o.customer?.name)}<br><small>${e(o.customer?.phone)} · ${e(o.customer?.address)}</small></td><td>${e(o.product_name)} × ${o.quantity}<br><small>${e(o.product_variant)}</small></td><td>${money(o.total_minor)}${Number(o.discount_minor) ? `<br><small>${e(o.offer_name)}: -${money(o.discount_minor)}</small>` : ''}</td><td>${status(o.status)}</td>
      <td class="actions">${o.status === 'pending_seller_confirmation' ? `<button data-order="${e(o.id)}/confirm">Accept</button><button class="danger" data-order="${e(o.id)}/reject">Reject</button>` : ''}</td></tr>`))}</div>`);
    $$('[data-order]').forEach(b => { b.onclick = async () => {
      if (!confirm('Apply this order decision?')) return;
      try { await api('/api/orders/' + b.dataset.order, {}); await load(); toast('Order updated'); } catch (err) { toast(err.message); }
    }; });
    return;
  }
  if (page === 'Customers') {
    shell(heading('Customers', 'Customer details from submitted orders.') + `<div class="card">${table(['Name', 'Phone', 'Address', 'Order'], orders.map(o => `<tr><td>${e(o.customer?.name)}</td><td>${e(o.customer?.phone)}</td><td>${e(o.customer?.address)}</td><td>${short(o.id)}</td></tr>`))}</div>`);
    return;
  }
  if (page === 'Bot playground') {
    const scenarios = ['hello', 'kalo tshirt ache?', '/catalog', ...products.slice(0, 3).map(p => '/buy ' + p.sku + ' 1'), '/confirm', '/orders', '/human', '/cancel'];
    shell(heading('Bot playground', 'Test a real conversation without connecting Facebook.') +
      `<div class="two"><div class="card"><div class="row"><h2>Customer simulator</h2><select id="language" class="search" aria-label="Conversation language"><option value="en">English</option><option value="bn">বাংলা</option></select><button id="new">New conversation</button></div>
      <div class="chat" id="chat">${chat.map(m => `<div class="bubble ${m.role === 'customer' ? 'customer' : ''}">${e(m.text)}</div>${productCards(m.products)}`).join('') || '<div class="empty">Start a conversation to test the bot.</div>'}</div>
      <form class="compose" id="compose"><input name="text" placeholder="Ask about a product…" aria-label="Message" required ${sim ? '' : 'disabled'}><button ${sim ? '' : 'disabled'}>Send</button></form></div>
      <div class="card"><h2>Test scenarios</h2><p>Click to send these as the customer.</p>${scenarios.map(t => `<p><button class="secondary" data-say="${e(t)}">${e(t)}</button></p>`).join('')}<small>Checkout uses explicit commands. Use fictional customer data while testing.</small></div></div>`);
    $('#new').onclick = async () => { try { sim = await api('/portal/simulator', { language: $('#language').value }); chat = []; render(); toast('Conversation started'); } catch (err) { toast(err.message); } };
    $('#compose').onsubmit = async ev => { ev.preventDefault(); await say(new FormData(ev.target).get('text')); };
    $$('[data-say]').forEach(b => { b.onclick = () => say(b.dataset.say); });
    $('#chat').scrollTop = 99999;
    return;
  }
  if (page === 'Live inbox') {
    shell(heading('Live inbox', 'Inspect conversations and manage human handoff.') +
      `<div class="two"><div class="card"><h2>Conversations</h2>${conversations.map(c => `<button class="secondary conversation" data-conv="${e(c.id)}">${short(c.id)} · ${e(c.stage)}</button>`).join('') || 'No conversations yet.'}<button id="refresh">Refresh</button></div>
      <div class="card" id="thread"><div class="empty">Select a conversation.</div></div></div>`);
    $('#refresh').onclick = load;
    $$('[data-conv]').forEach(b => { b.onclick = () => thread(b.dataset.conv); });
    return;
  }
  if (page === 'Channels') { channelsPage().catch(err => toast(err.message)); return; }
  if (page === 'AI settings') { aiSettingsPage().catch(err => toast(err.message)); return; }
  if (page === 'Offers') { offersPage().catch(err => toast(err.message)); return; }
  if (page === 'Bot replies') { botRepliesPage(); return; }
  if (page === 'Subscription') { subscriptionPage(); return; }
  shell(heading('Settings', 'Account and workspace details.') + `<div class="card"><h2>${e(user.name)}</h2><p>Sign-in email: <strong>${e(user.email)}</strong></p><p>Role: ${e(user.role)}</p><p class="muted">Sessions expire after eight hours.</p></div>` + accountCards());
  bindAccountForms();
}

// ---------- bot replies: the seller's wording and keyword rules ----------
async function botRepliesPage() {
  let data;
  try { const [r, k] = await Promise.all([api('/api/bot/replies'), api('/api/bot/rules')]); data = { ...r, rules: k.rules }; }
  catch (err) { toast(err.message); return; }
  const { defaults, replies, rules } = data;
  shell(heading('Bot replies', 'Choose what your bot says. Prices and stock still come from your product list.') +
    `<div class="card"><div class="row"><h2>Keyword replies</h2><button id="addrule">+ Add keyword reply</button></div>
      <p class="muted">When a customer's message contains one of the keywords, the bot sends your reply. Keyword replies are checked before every other reply. Write keywords in English, Bangla or Banglish, for example: <em>return, ferot, ফেরত</em>. Your shop starts with a few example keyword replies: check them and edit or delete them to match your shop. When two keyword replies match, the newest one is used.</p>
      <div id="ruleeditor"></div>
      ${table(['Keywords', 'Reply', ''], rules.map(r => `<tr><td>${r.keywords.map(k => `<span class="pill">${e(k)}</span>`).join(' ')}</td><td class="replytext">${e(r.reply)}</td>
        <td class="actions"><button class="secondary" data-rule="${e(r.id)}">Edit</button><button class="danger" data-delrule="${e(r.id)}">Delete</button></td></tr>`))}</div>
    <div class="card"><h2>Standard replies</h2>
      <p class="muted">Rewrite any built-in reply in English and Bangla. Leave a box empty to use the default text shown in it. You can use {shop} for your shop name, {delivery_fee} for your delivery charge and, in the unavailable reply, {product} for the product.</p>
      ${Object.entries(defaults).map(([key, d]) => `<form class="replyform" data-key="${e(key)}"><h3>${e(d.label)}</h3>
        <label for="r-${e(key)}-en">English</label><textarea id="r-${e(key)}-en" name="en" rows="3" maxlength="1000" placeholder="${e(d.en)}">${e(replies[key]?.en || '')}</textarea>
        <label for="r-${e(key)}-bn">বাংলা</label><textarea id="r-${e(key)}-bn" name="bn" rows="3" maxlength="1000" placeholder="${e(d.bn)}">${e(replies[key]?.bn || '')}</textarea>
        <div class="row"><small class="muted">${replies[key] ? 'Using your text' : 'Using the default text'}</small><button>Save</button></div></form>`).join('')}</div>`);

  const ruleForm = rule => {
    $('#ruleeditor').innerHTML = `<form id="ruleform" class="card replyform"><h3>${rule.id ? 'Edit' : 'New'} keyword reply</h3>
      <label for="rk">Keywords (comma separated)</label><input id="rk" name="keywords" required maxlength="700" placeholder="return, ferot, ফেরত" value="${e((rule.keywords || []).join(', '))}">
      <label for="rr">Bot reply</label><textarea id="rr" name="reply" rows="4" required maxlength="1000" placeholder="You can return an item within 3 days of delivery.">${e(rule.reply || '')}</textarea>
      <div class="row"><button type="button" class="secondary" id="rulecancel">Cancel</button><button>Save keyword reply</button></div></form>`;
    $('#rulecancel').onclick = () => { $('#ruleeditor').innerHTML = ''; };
    $('#ruleform').onsubmit = async ev => {
      ev.preventDefault();
      const f = Object.fromEntries(new FormData(ev.target));
      const keywords = f.keywords.split(',').map(x => x.trim()).filter(Boolean);
      if (!keywords.length) { toast('Add at least one keyword'); return; }
      try { await api('/api/bot/rules', { ...(rule.id ? { id: rule.id } : {}), keywords, reply: f.reply }); toast('Keyword reply saved'); botRepliesPage(); }
      catch (err) { toast(err.message); }
    };
    $('#rk').focus();
  };
  $('#addrule').onclick = () => ruleForm({});
  $$('[data-rule]').forEach(b => { b.onclick = () => ruleForm(rules.find(r => r.id === b.dataset.rule)); });
  $$('[data-delrule]').forEach(b => { b.onclick = async () => {
    if (!confirm('Delete this keyword reply?')) return;
    try { await api('/api/bot/rules/' + b.dataset.delrule, undefined, 'DELETE'); toast('Keyword reply deleted'); botRepliesPage(); } catch (err) { toast(err.message); }
  }; });
  $$('form[data-key]').forEach(form => { form.onsubmit = async ev => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    try { await api('/api/bot/replies', { key: form.dataset.key, en: f.en, bn: f.bn }); toast('Reply saved'); botRepliesPage(); } catch (err) { toast(err.message); }
  }; });
}

// ---------- own account: change password / sign-in email (admin and sellers) ----------
function accountCards() {
  return `<div class="grid2">
    <div class="card"><h2>Change password</h2>
      <form id="pwform" novalidate>
        <label for="pw_current">Current password</label><input id="pw_current" name="current_password" type="password" required autocomplete="current-password">
        <label for="pw_new">New password</label><input id="pw_new" name="new_password" type="password" minlength="12" maxlength="128" required autocomplete="new-password" aria-describedby="pw_hint">
        <label for="pw_repeat">Repeat new password</label><input id="pw_repeat" name="repeat" type="password" minlength="12" maxlength="128" required autocomplete="new-password">
        <div class="pwrow"><small id="pw_hint">At least 12 characters. Other devices will be signed out.</small><label class="inline"><input type="checkbox" id="pw_show"> Show</label></div>
        <div id="pw_error" class="formerror" role="alert" aria-live="assertive"></div>
        <button id="pw_submit">Change password</button>
      </form></div>
    <div class="card"><h2>Change sign-in email</h2>
      <form id="emailform" novalidate>
        <label for="em_new">New email address</label><input id="em_new" name="new_email" type="email" required autocomplete="email">
        <label for="em_current">Current password</label><input id="em_current" name="current_password" type="password" required autocomplete="current-password">
        <div id="em_error" class="formerror" role="alert" aria-live="assertive"></div>
        <button id="em_submit">Change email</button>
      </form></div>
  </div>`;
}
function bindAccountForms() {
  $('#pw_show').onchange = ev => { for (const id of ['#pw_current', '#pw_new', '#pw_repeat']) $(id).type = ev.target.checked ? 'text' : 'password'; };
  $('#pwform').onsubmit = async ev => {
    ev.preventDefault();
    const data = Object.fromEntries(new FormData(ev.target)), error = $('#pw_error');
    error.textContent = '';
    if (!data.current_password) { error.textContent = 'Enter your current password.'; return; }
    if (String(data.new_password).length < 12) { error.textContent = 'New password must be at least 12 characters.'; return; }
    if (data.new_password !== data.repeat) { error.textContent = 'The new passwords do not match.'; return; }
    $('#pw_submit').disabled = true;
    try {
      await api('/auth/password', { current_password: data.current_password, new_password: data.new_password });
      ev.target.reset();
      toast('Password changed. Other devices were signed out.');
    } catch (err) { error.textContent = err.message; }
    $('#pw_submit').disabled = false;
  };
  $('#emailform').onsubmit = async ev => {
    ev.preventDefault();
    const data = Object.fromEntries(new FormData(ev.target)), error = $('#em_error');
    error.textContent = '';
    if (!/^\S+@\S+\.\S+$/.test(data.new_email)) { error.textContent = 'Enter a valid email address.'; return; }
    if (!data.current_password) { error.textContent = 'Enter your current password.'; return; }
    $('#em_submit').disabled = true;
    try {
      const updated = await api('/auth/email', data);
      user = { ...user, email: updated.email };
      toast(`Sign-in email changed to ${updated.email}.`);
      render();
    } catch (err) { error.textContent = err.message; $('#em_submit').disabled = false; }
  };
}

function subscriptionPage() {
  const { subscription: sub, plans, payments, payment_methods: methods = [] } = subscription;
  const waiting = payments.find(p => p.status === 'pending');
  const current = plans.find(p => p.id === sub.effective_plan);
  const planState = sub.effective_plan === 'free'
    ? (sub.expired ? `<p class="notice warn">Your ${e(sub.plan)} plan expired. You are on the Free plan until you renew.</p>` : '<p>You are on the Free plan.</p>')
    : `<p>Active until <strong>${date(sub.expires_at)}</strong> (${daysLeft(sub.expires_at)} days left). Renewing adds 30 days to the end date.</p>`;
  shell(heading('Subscription', 'Choose a plan and pay by mobile banking or bank transfer. Plans start after the admin verifies your payment.') +
    `<div class="two"><div class="card"><div class="row"><h2>${e(current.name)} plan</h2>${status(sub.status)}</div>${planState}
      <p>AI replies this month: <strong>${sub.ai_used} / ${sub.ai_limit}</strong></p><progress max="${sub.ai_limit}" value="${sub.ai_used}"></progress>
      ${sub.ai_remaining === 0 ? '<p class="notice warn">AI allowance used up. Customers still get catalogue replies.</p>' : ''}</div>
    <div class="card"><h2>How payment works</h2><ol class="paysteps"><li>Pick a plan below.</li><li>Choose a payment method and send the exact amount to the account shown. Read the method's note.</li><li>Enter the number or account you paid from and the transaction ID or reference number.</li><li>The admin verifies it, usually within a few hours, and your plan starts.</li></ol></div></div>
    ${waiting ? `<div class="notice">Your payment of <strong>${money(waiting.amount_minor)}</strong> via ${e(waiting.method)} (TrxID ${e(waiting.trx_id)}) for the <strong>${e(waiting.plan)}</strong> plan is waiting for verification.</div>` : ''}
    <div class="plangrid">${planCards(plans, T.en, plan => {
      if (plan.id === 'free') return `<button class="secondary" disabled>${sub.effective_plan === 'free' ? 'Current plan' : 'Included'}</button>`;
      const label = sub.effective_plan === plan.id ? `Renew for ${plan.days} days` : `Get ${plan.name}`;
      return `<button data-buy="${e(plan.id)}" ${waiting ? 'disabled' : ''}>${e(label)}</button>`;
    })}</div>
    <div id="payform"></div>
    <div class="card"><h2>Payment history</h2>${table(['Date', 'Plan', 'Amount', 'Method', 'Paid from', 'TrxID', 'Status', 'Note'], payments.map(p =>
      `<tr><td>${e(new Date(p.created_at).toLocaleDateString('en-GB'))}</td><td>${e(p.plan)}</td><td>${money(p.amount_minor)}</td><td>${e(p.method)}</td><td>${e(p.sender)}</td><td>${e(p.trx_id)}</td><td>${status(p.status)}</td><td>${e(p.reason || '')}</td></tr>`))}</div>`);
  const openForm = planId => {
    const plan = plans.find(p => p.id === planId);
    if (!methods.length) {
      $('#payform').innerHTML = `<div class="card payform"><h2>Pay for ${e(plan.name)}: ${money(plan.price_minor)}</h2><p class="notice warn">Payment methods are not set up yet. Please contact the platform admin.</p></div>`;
      return;
    }
    $('#payform').innerHTML = `<div class="card payform"><h2>Pay for ${e(plan.name)}: ${money(plan.price_minor)}</h2>
      <form id="payment" class="formgrid" novalidate>
        <fieldset class="full methods"><legend>Payment method</legend>
          ${methods.map((m, i) => `<label class="inline"><input type="radio" name="method_id" value="${e(m.id)}" ${i === 0 ? 'checked' : ''}> ${e(m.name)}${m.kind === 'bank' ? ' (bank transfer)' : ''}</label>`).join('')}</fieldset>
        <div class="full" id="methodinfo"></div>
        <div><label for="sender" id="senderlabel"></label><input id="sender" name="sender" required></div>
        <div><label for="trx" id="trxlabel"></label><input id="trx" name="trx_id" required autocomplete="off"></div>
        <div id="payerror" class="formerror full" role="alert"></div>
        <div class="full row"><button id="paysubmit">Submit for verification</button><button type="button" class="secondary" id="paycancel">Cancel</button></div>
      </form></div>`;
    const show = () => {
      const m = methods.find(x => x.id === new FormData($('#payment')).get('method_id'));
      const bank = m.kind === 'bank';
      $('#methodinfo').innerHTML = `<p>Send <strong>${money(plan.price_minor)}</strong> to:</p>${methodDetails(m)}`;
      $('#senderlabel').textContent = bank ? 'Account you paid from (name or number)' : 'Number you paid from';
      $('#sender').placeholder = bank ? 'e.g. Rahim Traders, A/C 1234' : '01XXXXXXXXX';
      $('#sender').inputMode = bank ? 'text' : 'tel';
      $('#trxlabel').textContent = bank ? 'Transaction or reference number' : 'Transaction ID (TrxID)';
      $('#trx').placeholder = bank ? 'From your bank slip or app' : 'e.g. 9A7B3C2D1E';
    };
    $$('#payment input[name="method_id"]').forEach(r => { r.onchange = show; });
    show();
    $('#paycancel').onclick = () => { $('#payform').innerHTML = ''; };
    $('#payment').onsubmit = async ev => {
      ev.preventDefault();
      const data = Object.fromEntries(new FormData(ev.target));
      try {
        $('#paysubmit').disabled = true;
        await api('/portal/subscription/request', { plan: planId, amount_minor: plan.price_minor, method_id: data.method_id, sender: data.sender, trx_id: data.trx_id });
        pendingPlan = null; toast('Payment submitted. The admin will verify it soon.'); await load();
      } catch (err) { $('#payerror').textContent = err.message; $('#paysubmit').disabled = false; }
    };
    $('#payform').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  $$('[data-buy]').forEach(b => { b.onclick = () => openForm(b.dataset.buy); });
  if (pendingPlan && !waiting && plans.some(p => p.id === pendingPlan)) { openForm(pendingPlan); pendingPlan = null; }
}

const imageUrl = p => `/portal/images/${encodeURIComponent(p.sku)}?v=${encodeURIComponent(p.image_version || '')}`;
const thumb = p => p.has_image
  ? `<img class="thumb" src="${e(imageUrl(p))}" alt="${e(p.name)}" loading="lazy">`
  : '<span class="thumb empty-thumb" aria-hidden="true">▦</span>';
// Product pictures shown under a bot reply in the playground (customers never see stock counts).
function productCards(list) {
  const withImages = (list || []).filter(p => p.has_image);
  if (!withImages.length) return '';
  return `<div class="productcards">${withImages.map(p => `<figure class="productcard"><img src="${e(imageUrl(p))}" alt="${e(p.name)} ${e(p.variant)}" loading="lazy">
    <figcaption><strong>${e(p.name)}</strong><br><small>${e(p.variant)} · ${money(p.price_minor)}${p.in_stock ? '' : ' · Out of stock'}</small></figcaption></figure>`).join('')}</div>`;
}

const readAsDataUrl = file => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(new Error('Could not read the file'));
  reader.readAsDataURL(file);
});

function imageSection(p) {
  if (!p.sku) return '<div class="full imagebox"><p class="muted">Save the product first, then you can add a picture.</p></div>';
  return `<div class="full imagebox"><div class="imagepreview">${p.has_image ? `<img src="${e(imageUrl(p))}" alt="${e(p.name)}">` : '<span class="empty-thumb big-thumb" aria-hidden="true">▦</span>'}</div>
    <div><label for="imagefile">Product picture</label><input type="file" id="imagefile" accept="image/jpeg,image/png,image/webp">
    <small>JPG, PNG or WebP, up to 1 MB. Customers see it next to the product in chat.</small>
    <div class="row imageactions"><button type="button" id="uploadimage">Upload picture</button>${p.has_image ? '<button type="button" class="danger" id="removeimage">Remove picture</button>' : ''}</div>
    <div id="imageerror" class="formerror" role="alert"></div></div></div>`;
}

function bindImage(p) {
  if (!p.sku) return;
  const reopen = async message => { toast(message); await load(); page = 'Products'; edit(products.find(x => x.sku === p.sku) || p); };
  $('#uploadimage').onclick = async () => {
    const file = $('#imagefile').files[0], error = $('#imageerror');
    error.textContent = '';
    if (!file) { error.textContent = 'Choose a picture first.'; return; }
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) { error.textContent = 'Use a JPG, PNG or WebP picture.'; return; }
    if (file.size > 1024 * 1024) { error.textContent = 'The picture must be 1 MB or smaller. Try resizing it.'; return; }
    try { $('#uploadimage').disabled = true; await api(`/api/products/${encodeURIComponent(p.sku)}/image`, { image: await readAsDataUrl(file) }); await reopen('Picture uploaded'); }
    catch (err) { error.textContent = err.message; $('#uploadimage').disabled = false; }
  };
  if ($('#removeimage')) $('#removeimage').onclick = async () => {
    if (!confirm('Remove this picture?')) return;
    try { await api(`/api/products/${encodeURIComponent(p.sku)}/image/delete`, {}); await reopen('Picture removed'); } catch (err) { toast(err.message); }
  };
}

function edit(p) {
  $('#editor').innerHTML = `<div class="card"><h2>${p.sku ? 'Edit' : 'Add'} product</h2><form id="product" class="formgrid">${imageSection(p)}${[
    ['sku', 'SKU', p.sku], ['name', 'Name', p.name], ['variant', 'Variant', p.variant], ['price', 'Price (BDT)', p.price_minor ? p.price_minor / 100 : ''],
    ['stock', 'Stock', p.stock ?? 0], ['keywords', 'Search keywords (comma separated)', p.keywords?.join(', ')],
  ].map(([n, l, v]) => `<div><label for="f-${n}">${l}</label><input id="f-${n}" name="${n}" value="${e(v)}" ${n === 'sku' && p.sku ? 'readonly' : ''} ${n === 'keywords' ? '' : 'required'}></div>`).join('')}<button class="full">Save product</button></form></div>`;
  $('#product').onsubmit = async ev => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(ev.target));
    try {
      await api('/api/products', { sku: f.sku.toUpperCase(), name: f.name, variant: f.variant, price_minor: Math.round(Number(f.price) * 100), stock: Number(f.stock), keywords: f.keywords.split(',').map(x => x.trim()).filter(Boolean) });
      const isNew = !p.sku;
      await load(); toast(isNew ? 'Product saved. You can now add a picture.' : 'Product saved');
      if (isNew) edit(products.find(x => x.sku === f.sku.toUpperCase()) || {});
    } catch (err) { toast(err.message); }
  };
  bindImage(p);
  $('#f-name').focus();
}

async function importCsv(input) {
  const file = input.files[0]; input.value = '';
  if (!file) return;
  const out = $('#csvresult');
  if (file.size > 250000) { toast('CSV file is too large (max 250 KB)'); return; }
  try {
    const result = await api('/api/products/import', { csv: await file.text() });
    out.innerHTML = ''; toast(`Imported ${result.imported} product(s)`); await load();
  } catch (err) {
    out.innerHTML = `<div class="notice warn"><strong>${e(err.message)}</strong>${(err.data?.errors || []).map(x => `<p>Row ${e(x.row)}: ${e(x.message)}</p>`).join('')}</div>`;
  }
}

async function say(text) {
  if (!sim) return toast('Start a conversation first');
  try {
    const r = await api('/portal/chat', { text, message_id: crypto.randomUUID() });
    chat.push({ role: 'customer', text });
    chat.push({ role: 'bot', text: r.reply || (r.paused ? 'No reply: bot replies are turned off (AI settings).' : 'Human handoff active; no automated reply.'), products: r.products || [] });
    await load();
  } catch (err) { toast(err.message); }
}

async function thread(id) {
  try {
    const r = await api('/api/conversations/' + id + '/messages');
    const c = conversations.find(x => x.id === id);
    $('#thread').innerHTML = `<h2>Conversation ${short(id)}</h2><div class="chat">${r.messages.map(m => `<div class="bubble ${m.role === 'customer' ? 'customer' : ''}"><small>${e(m.role)}</small><br>${e(m.text)}</div>`).join('')}</div>
      ${c.human ? '<form class="compose" id="reply"><input name="text" required placeholder="Local seller reply" aria-label="Seller reply"><button>Send</button></form><button id="resume">Resume bot</button>'
        : `<div class="row"><p>${botSettings?.bot_enabled === false ? 'Bot replies are off for the whole shop.' : 'Bot active. The customer can request /human.'}</p><button class="secondary" id="takeover">Take over this chat</button></div>`}`;
    if (!c.human) $('#takeover').onclick = async () => {
      try { await api('/api/conversations/' + id + '/takeover', {}); toast('You took over this chat. The bot is quiet here until you press Resume bot.'); await load(); thread(id); }
      catch (err) { toast(err.message); }
    };
    if (c.human) {
      $('#reply').onsubmit = async ev => { ev.preventDefault(); try { await api('/api/conversations/' + id + '/reply', { text: new FormData(ev.target).get('text') }); thread(id); } catch (err) { toast(err.message); } };
      $('#resume').onclick = async () => { await api('/api/conversations/' + id + '/resume', {}); await load(); thread(id); };
    }
  } catch (err) { toast(err.message); }
}

// ---------- admin console ----------
async function adminRender() {
  try {
    if (page === 'Overview') {
      const [{ sellers }, { payments }, { plans }, { counts }] = await Promise.all([api('/admin/sellers'), api('/admin/payments'), api('/admin/plans'), api('/admin/inquiries?status=new')]);
      const month = new Date().toISOString().slice(0, 7);
      const revenue = payments.filter(p => p.status === 'approved' && String(p.decided_at).startsWith(month)).reduce((sum, p) => sum + p.amount_minor, 0);
      const pendingCount = payments.filter(p => p.status === 'pending').length;
      shell(heading('Platform administration', 'Sellers, plans and payments.') +
        (pendingCount ? `<div class="notice">${pendingCount} payment(s) waiting for verification. <button class="link" data-goto="Payments">Review now</button></div>` : '') +
        (counts.new ? `<div class="notice">${counts.new} new inquir${counts.new === 1 ? 'y' : 'ies'} from the website. <button class="link" data-goto="Inquiries">Read now</button></div>` : '') +
        `<div class="grid">${metric('Sellers', sellers.length)}${metric('Paid plans active', sellers.filter(s => s.subscription.effective_plan !== 'free').length)}${metric('Pending payments', pendingCount)}${metric('Revenue this month', money(revenue))}</div>
        <div class="card"><h2>Plan mix</h2>${plans.map(plan => { const n = sellers.filter(s => s.subscription.effective_plan === plan.id).length; return `<p>${e(plan.current?.name || plan.id)} · ${n}</p><progress max="${Math.max(1, sellers.length)}" value="${n}"></progress>`; }).join('')}
        <p class="muted">Suspended sellers: ${sellers.filter(s => s.subscription.status === 'suspended').length}</p></div>`);
      $$('[data-goto]').forEach(b => { b.onclick = () => { page = b.dataset.goto; render(); }; });
      return;
    }
    if (page === 'Sellers') { await adminSellers(); return; }
    if (page === 'Payments') { await adminPayments(); return; }
    if (page === 'Payment methods') { await adminPaymentMethods(); return; }
    if (page === 'Plans') { await adminPlans(); return; }
    if (page === 'Inquiries') { await adminInquiries(); return; }
    if (page === 'Messenger') { await adminMessenger(); return; }
    if (page === 'AI providers') { await adminAiProviders(); return; }
    const [{ accounts }, platform] = await Promise.all([api('/admin/accounts'), api('/admin/settings')]);
    shell(heading('Settings', 'Your admin account and all portal accounts.') +
      `<div class="card"><h2>${e(user.name)}</h2><p>Sign-in email: <strong>${e(user.email)}</strong></p></div>` +
      `<div class="card"><h2>Support email</h2><p class="muted">Shown on the website contact section and on the Privacy Policy, Terms and Data Deletion pages. Replies to inquiries use it as the reply-to address.</p>
        <form id="supportform" class="formgrid"><div><label for="support-email">Support email</label><input id="support-email" name="support_email" type="email" maxlength="254" placeholder="e.g. support@yourshop.com" value="${e(platform.support_email)}"></div>
        <button class="full">Save support email</button></form>
        ${!platform.support_email && platform.env_support_email ? `<p class="muted small">Not set here, so the server setting is used: ${e(platform.env_support_email)}</p>` : ''}
        ${platform.email_ready ? '' : '<p class="notice warn">Sending email is not set up (SMTP_USER and SMTP_PASS), so inquiry replies cannot be sent yet.</p>'}</div>` + accountCards() +
      `<div class="card"><h2>Portal accounts</h2>${table(['Name', 'Email', 'Role'], accounts.map(a => `<tr><td>${e(a.name)}</td><td>${e(a.email)}</td><td>${status(a.role)}</td></tr>`))}
      <p class="muted">Payment details shown to sellers are managed on the <button class="link" data-goto="Payment methods">Payment methods</button> page.</p></div>`);
    $$('[data-goto]').forEach(b => { b.onclick = () => { page = b.dataset.goto; render(); }; });
    bindAccountForms();
    $('#supportform').onsubmit = async ev => {
      ev.preventDefault();
      try { await api('/admin/settings', { support_email: new FormData(ev.target).get('support_email').trim() }); toast('Support email saved'); render(); }
      catch (err) { toast(err.message); }
    };
  } catch (err) { toast(err.message); }
}

async function adminSellers() {
  const [{ sellers }, { plans }] = await Promise.all([api('/admin/sellers'), api('/admin/plans')]);
  adminPlanOptions = plans.filter(p => p.current).map(p => [p.id, p.current.name + (p.archived ? ' (hidden)' : '')]);
  const selected = sellers.find(s => s.tenant_id === adminSelected);
  shell(heading('Sellers', 'Plans, usage and account controls.') +
    `<div class="card">${table(['Seller', 'Plan', 'Expires', 'Status', 'AI replies', 'Products / orders', ''], sellers.map(s =>
      `<tr><td><strong>${e(s.name)}</strong><br><small>${e(s.email)}</small></td><td>${e(s.subscription.effective_plan)}${s.subscription.expired ? ' <small>(expired)</small>' : ''}</td><td>${date(s.subscription.expires_at)}</td>
      <td>${status(s.subscription.status)}</td><td>${s.subscription.ai_used} / ${s.subscription.ai_limit}</td><td>${s.stats.products} / ${s.stats.orders}</td>
      <td><button class="secondary" data-manage="${e(s.tenant_id)}">Manage</button></td></tr>`))}</div>
    <div id="manage">${selected ? manageCard(selected) : ''}</div>`);
  $$('[data-manage]').forEach(b => { b.onclick = () => { adminSelected = b.dataset.manage; adminSellers(); }; });
  if (selected) bindManage(selected);
}

function manageCard(s) {
  const sub = s.subscription;
  return `<div class="card"><div class="row"><h2>Manage ${e(s.name)}</h2>${status(sub.status)}</div>
    ${sub.status === 'suspended' ? `<p class="notice warn">Suspended: ${e(sub.suspended_reason || 'no reason given')}. The seller cannot sign in and the bot does not reply.</p>` : ''}
    <div class="two">
      <div><h3>Plan</h3><p>Current: <strong>${e(sub.effective_plan)}</strong>${sub.expires_at ? ` until ${date(sub.expires_at)}` : ''}</p>
        <form id="planform" class="formgrid"><div><label for="plan">Plan</label><select id="plan" name="plan">${adminPlanOptions.map(([id, name]) => `<option value="${e(id)}">${e(name)}</option>`).join('')}</select></div>
        <div><label for="days">Days</label><input id="days" name="days" type="number" min="1" max="366" value="30"></div><button class="full">Set plan</button></form></div>
      <div><h3>Account</h3>
        ${sub.status === 'suspended' ? '<button id="reactivate">Reactivate seller</button>' : '<form id="suspendform"><label for="reason">Suspension reason</label><input id="reason" name="reason" minlength="3" maxlength="200" required placeholder="e.g. Unpaid invoice / policy violation"><button class="danger">Suspend seller</button></form>'}
        <h3>Security</h3><div class="row"><button class="secondary" id="rotate">Rotate API token</button><button class="secondary" id="resetpw">Reset password</button></div>
        <p class="muted small">Rotating the token invalidates the old one immediately; the portal keeps working with the new one. Resetting the password signs the seller out.</p>
        <div id="newpw" role="status"></div></div>
    </div></div>`;
}

function bindManage(s) {
  const act = async (action, body = {}, message) => {
    try { const r = await api(`/admin/sellers/${s.tenant_id}/${action}`, body); toast(message); return r; } catch (err) { toast(err.message); return null; }
  };
  $('#plan').value = s.subscription.effective_plan;
  $('#planform').onsubmit = async ev => { ev.preventDefault(); const f = Object.fromEntries(new FormData(ev.target)); if (await act('plan', { plan: f.plan, days: Number(f.days) }, 'Plan updated')) adminSellers(); };
  if ($('#reactivate')) $('#reactivate').onclick = async () => { if (await act('reactivate', {}, 'Seller reactivated')) adminSellers(); };
  if ($('#suspendform')) $('#suspendform').onsubmit = async ev => { ev.preventDefault(); if (!confirm(`Suspend ${s.name}? Their bot will stop replying.`)) return; if (await act('suspend', { reason: new FormData(ev.target).get('reason') }, 'Seller suspended')) adminSellers(); };
  $('#rotate').onclick = async () => { if (confirm('Rotate this seller’s API token?')) await act('rotate-token', {}, 'API token rotated'); };
  $('#resetpw').onclick = async () => {
    if (!confirm(`Reset the password for ${s.email}?`)) return;
    const r = await act('reset-password', {}, 'Password reset');
    if (r) $('#newpw').innerHTML = `<p class="notice">New password for ${e(s.email)}: <code>${e(r.password)}</code><br><small>Shown once. Send it to the seller privately.</small></p>`;
  };
}

async function adminPayments() {
  const { payments } = await api('/admin/payments' + (adminTab === 'all' ? '' : '?status=' + adminTab));
  shell(heading('Payments', 'Check each transaction ID in your mobile banking or bank account before approving.') +
    `<div class="tabs" role="tablist">${['pending', 'approved', 'rejected', 'all'].map(tab => `<button role="tab" class="${tab === adminTab ? '' : 'secondary'}" aria-selected="${tab === adminTab}" data-tab="${tab}">${tab[0].toUpperCase() + tab.slice(1)}</button>`).join('')}</div>
    <div class="card">${table(['Date', 'Seller', 'Plan', 'Amount', 'Method', 'Paid from', 'TrxID', 'Status', ''], payments.map(p =>
      `<tr><td>${e(new Date(p.created_at).toLocaleString('en-GB'))}</td><td>${e(p.seller_name)}<br><small>${e(p.seller_email)}</small></td><td>${e(p.plan)}</td><td>${money(p.amount_minor)}</td><td>${e(p.method)}</td><td>${e(p.sender)}</td><td><code>${e(p.trx_id)}</code></td><td>${status(p.status)}${p.reason ? `<br><small>${e(p.reason)}</small>` : ''}</td>
      <td class="actions">${p.status === 'pending' ? `<button data-pay="${e(p.id)}/approve">Approve</button><button class="danger" data-pay="${e(p.id)}/reject">Reject</button>` : ''}</td></tr>`))}</div>`);
  $$('[data-tab]').forEach(b => { b.onclick = () => { adminTab = b.dataset.tab; adminPayments(); }; });
  $$('[data-pay]').forEach(b => { b.onclick = async () => {
    const [id, decision] = b.dataset.pay.split('/');
    let reason = null;
    if (decision === 'reject') { reason = prompt('Reason shown to the seller (e.g. "TrxID not found"):'); if (!reason) return; }
    else if (!confirm('Approve this payment? The plan starts immediately.')) return;
    try { await api(`/admin/payments/${id}/${decision}`, { reason }); toast(decision === 'approve' ? 'Payment approved, plan activated' : 'Payment rejected'); adminPayments(); } catch (err) { toast(err.message); }
  }; });
}

// ---------- AI settings (seller): the AI moderator ----------
// ---------- Offers (seller): discounts the system applies to prices and order totals ----------
let offerEdit = null; // the offer being edited: an offer, {} for a new one, or null
const DHAKA_MS = 6 * 3600000;
const toDhakaInput = ms => new Date(ms + DHAKA_MS).toISOString().slice(0, 16);
const fromDhakaInput = value => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ? Date.parse(`${value}:00Z`) - DHAKA_MS : NaN);
const dhakaTime = ms => new Date(ms + DHAKA_MS).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });

async function offersPage() {
  const { offers, products: items, now } = await api('/portal/offers');
  const phase = o => !o.active ? 'off' : now < o.starts_at ? 'scheduled' : now >= o.ends_at ? 'ended' : 'running';
  const what = o => o.kind === 'percent' ? `${o.value}% off each item` : o.kind === 'amount' ? `${money(o.value)} off each item` : 'Free delivery';
  const on = o => o.skus.length ? [...new Set(o.skus.map(s => items.find(p => p.sku === s)?.name || s))].join(', ') : 'All products';
  const rows = offers.map(o => `<tr><td><strong>${e(o.name)}</strong>${o.code ? `<br><small>Code: <code>${e(o.code)}</code></small>` : ''}</td>
    <td>${e(what(o))}${o.min_order_minor ? `<br><small>Orders of ${money(o.min_order_minor)}+</small>` : ''}</td><td>${e(on(o))}</td>
    <td>${e(dhakaTime(o.starts_at))} –<br>${e(dhakaTime(o.ends_at))}</td><td>${status(phase(o))}</td>
    <td class="actions"><button class="secondary" data-offeredit="${e(o.id)}">Edit</button>
      <button class="secondary" data-offertoggle="${e(o.id)}">${o.active ? 'Turn off' : 'Turn on'}</button>
      <button class="danger" data-offerdel="${e(o.id)}">Delete</button></td></tr>`);
  const f = offerEdit;
  const form = !f ? '' : (() => {
    const kind = f.kind || 'percent', chosen = new Set(f.skus || []);
    const starts = f.starts_at ?? now, ends = f.ends_at ?? now + 7 * 86400000;
    return `<div class="card" id="offercard"><h2>${f.id ? 'Edit offer' : 'New offer'}</h2>
      <form id="offerform" novalidate>
        <div class="formgrid">
          <div><label for="of-name">Offer name (customers see it)</label><input id="of-name" name="name" maxlength="60" required value="${e(f.name || '')}" placeholder="e.g. Eid Offer"></div>
          <div><label for="of-kind">What the customer gets</label><select id="of-kind" name="kind">
            <option value="percent" ${kind === 'percent' ? 'selected' : ''}>A percent off each item</option>
            <option value="amount" ${kind === 'amount' ? 'selected' : ''}>Taka off each item</option>
            <option value="free_delivery" ${kind === 'free_delivery' ? 'selected' : ''}>Free delivery</option></select></div>
          <div id="of-valuebox"><label for="of-value" id="of-valuelabel"></label><input id="of-value" name="value" type="number" min="1" step="1" inputmode="numeric"
            value="${f.kind === 'amount' ? e(f.value / 100) : f.kind === 'percent' ? e(f.value) : ''}"></div>
          <div><label for="of-min">Minimum order in taka (optional)</label><input id="of-min" name="min" type="number" min="0" step="1" inputmode="numeric" value="${f.min_order_minor ? e(f.min_order_minor / 100) : ''}" placeholder="No minimum"></div>
          <div><label for="of-start">Starts (Dhaka time)</label><input id="of-start" name="starts" type="datetime-local" required value="${e(toDhakaInput(starts))}"></div>
          <div><label for="of-end">Ends (Dhaka time)</label><input id="of-end" name="ends" type="datetime-local" required value="${e(toDhakaInput(ends))}"></div>
          <div><label for="of-code">Coupon code (optional)</label><input id="of-code" name="code" maxlength="20" value="${e(f.code || '')}" placeholder="e.g. EID10" autocapitalize="characters"></div>
          <div><label class="inline"><input type="checkbox" name="active" ${f.active === false ? '' : 'checked'}> Offer is on</label></div>
        </div>
        <p class="muted small">With a coupon code, only customers who give the code get the offer (in chat, or <code>/code EID10</code>). The bot never tells anyone the code: share it yourself, for example in a Facebook post. Without a code, every customer gets it and the offer price is shown with the product.</p>
        <fieldset class="offerproducts"><legend>Which products</legend>
          <label class="inline"><input type="radio" name="scope" value="all" ${chosen.size ? '' : 'checked'}> All products</label>
          <label class="inline"><input type="radio" name="scope" value="some" ${chosen.size ? 'checked' : ''}> Only these:</label>
          <div id="of-list" class="offerlist">${items.map(p => `<label class="inline"><input type="checkbox" name="sku" value="${e(p.sku)}" ${chosen.has(p.sku) ? 'checked' : ''}> ${e(p.name)} <small class="muted">${e(p.variant || '')} · ${money(p.price_minor)}</small></label>`).join('') || '<p class="muted">Add products first.</p>'}</div>
        </fieldset>
        <div id="offererror" class="formerror" role="alert"></div>
        <div class="row"><button type="button" class="secondary" id="offercancel">Cancel</button><button>${f.id ? 'Save changes' : 'Create offer'}</button></div>
      </form></div>`;
  })();
  shell(heading('Offers', 'Run discounts and free delivery. The system works out every offer price; the AI and the bot only show it.') +
    `<div class="card"><div class="row"><h2>Your offers</h2><button id="offernew">New offer</button></div>
      ${table(['Offer', 'Gives', 'Products', 'Runs', 'Status', 'Actions'], rows)}
      <p class="muted small">One offer per order: when several fit, the customer gets the one that saves the most. Each order shows the offer it got. Price bargaining in chat is still passed to you.</p></div>` + form);
  $('#offernew').onclick = () => { offerEdit = {}; offersPage().then(() => $('#of-name')?.focus()); };
  $$('[data-offeredit]').forEach(b => { b.onclick = () => { offerEdit = offers.find(o => o.id === b.dataset.offeredit); offersPage().then(() => $('#offercard')?.scrollIntoView()); }; });
  $$('[data-offertoggle]').forEach(b => { b.onclick = async () => {
    const { id, ...o } = offers.find(x => x.id === b.dataset.offertoggle);
    try { await api(`/portal/offers/${id}`, { ...o, active: !o.active }); toast(o.active ? 'Offer turned off' : 'Offer turned on'); offersPage(); } catch (err) { toast(err.message); }
  }; });
  $$('[data-offerdel]').forEach(b => { b.onclick = async () => {
    if (!confirm('Delete this offer? Orders that already got it keep their price.')) return;
    try { await api(`/portal/offers/${b.dataset.offerdel}`, undefined, 'DELETE'); if (offerEdit?.id === b.dataset.offerdel) offerEdit = null; toast('Offer deleted'); offersPage(); } catch (err) { toast(err.message); }
  }; });
  if (!f) return;
  const sync = () => {
    const kind = $('#of-kind').value;
    $('#of-valuebox').hidden = kind === 'free_delivery';
    $('#of-valuelabel').textContent = kind === 'percent' ? 'Percent off (1–90)' : 'Taka off each item';
    $('#of-list').hidden = !$('input[name="scope"][value="some"]').checked;
  };
  $('#of-kind').onchange = sync;
  $$('input[name="scope"]').forEach(r => { r.onchange = sync; });
  sync();
  $('#offercancel').onclick = () => { offerEdit = null; offersPage(); };
  $('#offerform').onsubmit = async ev => {
    ev.preventDefault();
    const d = new FormData(ev.target), error = $('#offererror');
    const kind = d.get('kind'), raw = Number(d.get('value'));
    const body = {
      name: String(d.get('name') || '').trim(), kind,
      value: kind === 'percent' ? raw : kind === 'amount' ? Math.round(raw * 100) : 0,
      skus: d.get('scope') === 'some' ? d.getAll('sku') : [],
      min_order_minor: Math.round(Number(d.get('min') || 0) * 100),
      code: String(d.get('code') || '').trim().toUpperCase(),
      starts_at: fromDhakaInput(String(d.get('starts'))), ends_at: fromDhakaInput(String(d.get('ends'))),
      active: d.get('active') === 'on',
    };
    error.textContent = '';
    if (body.name.length < 2) { error.textContent = 'Give the offer a name.'; return; }
    if (kind !== 'free_delivery' && !(raw > 0)) { error.textContent = kind === 'percent' ? 'Enter the percent off.' : 'Enter the taka off.'; return; }
    if (d.get('scope') === 'some' && !body.skus.length) { error.textContent = 'Choose at least one product, or choose All products.'; return; }
    if (!Number.isFinite(body.starts_at) || !Number.isFinite(body.ends_at)) { error.textContent = 'Enter when the offer starts and ends.'; return; }
    try {
      await api(f.id ? `/portal/offers/${f.id}` : '/portal/offers', body);
      offerEdit = null; toast(f.id ? 'Offer saved' : 'Offer created'); offersPage();
    } catch (err) { error.textContent = err.message; }
  };
}

async function aiSettingsPage() {
  const ai = await api('/portal/ai');
  const sub = subscription.subscription;
  botSettings = ai;
  shell(heading('AI settings', 'Turn the bot on or off, and let the AI moderator chat with customers, suggest products and take orders.') +
    `<div class="card"><div class="row"><h2>Bot replies</h2>${status(ai.bot_enabled ? 'on' : 'off')}</div>
      <p>${ai.bot_enabled ? 'The bot answers your customers automatically: with AI when the AI moderator is on, otherwise with your rule-based replies.'
        : 'The bot is off. No automatic replies are sent (neither AI nor rule-based). Customers\' messages still arrive in Live inbox, and you answer them yourself, for example from your Facebook Page inbox.'}</p>
      <button id="bottoggle" class="${ai.bot_enabled ? 'danger' : ''}">${ai.bot_enabled ? 'Turn off all bot replies' : 'Turn bot replies on'}</button>
      <p class="muted small">To answer just one customer yourself, open the chat in Live inbox and press "Take over".</p></div>
    <div class="card"><div class="row"><h2>AI moderator</h2>${status(ai.ai_ready ? (ai.ai_moderator ? 'on' : 'off') : 'not_set_up')}</div>
      <form id="aiform">
        <label class="inline"><input type="checkbox" name="ai_moderator" ${ai.ai_moderator ? 'checked' : ''}> Let AI answer customers in their own words and take orders</label>
        <label for="ai-notes">Notes for the AI (optional): tone and shop policies</label>
        <textarea id="ai-notes" name="instructions" rows="4" maxlength="1000" placeholder="e.g. Talk politely in Banglish. Delivery inside Dhaka takes 1-2 days, outside 3-5 days. Exchange within 3 days if the size does not fit.">${e(ai.instructions)}</textarea>
        <div class="row"><small class="muted">At most 1000 characters. Do not write prices here: prices always come from your product list.</small><button>Save</button></div>
      </form>
      ${ai.ai_ready ? `<p class="muted">AI service: ${e(ai.providers.join(' → ') || 'Claude (server setting)')}</p>`
        : '<p class="notice warn">The platform admin has not set up an AI service yet. Until then, the rule-based bot answers.</p>'}
      <p>This month: <strong>${sub.ai_used} of ${sub.ai_limit}</strong> AI replies used on the ${e(sub.effective_plan)} plan.</p><progress max="${sub.ai_limit}" value="${sub.ai_used}"></progress>
      <p class="muted">When the allowance is used up or the AI service is unavailable, the rule-based bot answers instead. Commands like /catalog and /buy always work.</p></div>
    <div class="card"><h2>How orders stay safe</h2><ul class="safety">
      <li>Products, prices and stock come only from your product list. The AI cannot set or change a price.</li>
      <li>Before an order, the customer sees a summary made by the system (product, quantity, price, delivery, total) and must reply "yes".</li>
      <li>A reply that mentions an unknown price, a discount you did not set up in Offers, a free item or a confirmed order is blocked before it is sent.</li>
      <li>Offers from your Offers page are worked out by the system, not the AI, and checked again when the order is saved.</li>
      <li>Bargaining, complaints and changes to a sent order are passed to you. Every order still waits for your approval in Orders.</li>
      <li>Customers' phone numbers and emails are hidden from the AI service.</li></ul>
      <p class="muted">Try it in Channels → Test Messenger, or in the Bot playground.</p></div>`);
  $('#bottoggle').onclick = () => setBotEnabled(!ai.bot_enabled).then(() => { if (page === 'AI settings') aiSettingsPage(); });
  $('#aiform').onsubmit = async ev => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    try { await api('/portal/ai', { ai_moderator: f.get('ai_moderator') === 'on', instructions: f.get('instructions') || '' }); toast('AI settings saved'); aiSettingsPage(); }
    catch (err) { toast(err.message); }
  };
}

// ---------- AI providers (admin) ----------
async function adminAiProviders() {
  const { providers } = await api('/admin/ai');
  const card = p => `<form class="card aiprovider" data-provider="${e(p.provider)}">
      <div class="row"><h2>${e(p.label)}</h2>${status(p.enabled ? 'on' : 'off')}</div>
      <label class="inline"><input type="checkbox" name="enabled" ${p.enabled ? 'checked' : ''}> Use this provider</label>
      <div class="formgrid">
        <div><label for="key-${e(p.provider)}">API key</label><input id="key-${e(p.provider)}" name="api_key" type="password" autocomplete="off" placeholder="${p.has_key ? `Saved ${e(p.key_hint)} (leave empty to keep)` : 'Paste the API key'}"></div>
        <div><label for="model-${e(p.provider)}">Model name</label><input id="model-${e(p.provider)}" name="model" value="${e(p.model)}" placeholder="${p.default_model ? `${e(p.default_model)} (default)` : 'Model name from the provider'}"></div>
        <div><label for="pos-${e(p.provider)}">Order</label><select id="pos-${e(p.provider)}" name="position">${providers.map((_, i) => i + 1).map(n => `<option value="${n}" ${p.position === n ? 'selected' : ''}>${n}${n === 1 ? ' (tried first)' : ''}</option>`).join('')}</select></div>
      </div>
      <div class="row"><div class="row"><button>Save</button><button type="button" class="secondary" data-check="${e(p.provider)}" ${p.has_key ? '' : 'disabled'}>Check key</button></div>
        <button type="button" class="danger" data-removekey="${e(p.provider)}" ${p.has_key ? '' : 'disabled'}>Remove key</button></div>
      <p class="muted small checkresult" role="status"></p></form>`;
  shell(heading('AI providers', 'Choose which AI services the bot uses. If the first one fails, the next one is tried; if all fail, the rule-based bot answers.') +
    providers.map(card).join('') +
    `<div class="card"><h2>What is sent to the AI service</h2><ul class="safety">
      <li>The customer's messages in the chat, your product list (names, variants, prices) and your shop's answers.</li>
      <li>Phone numbers and emails are replaced with placeholders first. Names and delivery addresses are sent, because the AI collects them for the order.</li>
      <li>API keys are stored encrypted and never shown again. Usage is billed by the provider to the key's account.</li></ul></div>`);
  $$('.aiprovider').forEach(form => {
    const provider = form.dataset.provider, result = form.querySelector('.checkresult');
    form.onsubmit = async ev => {
      ev.preventDefault();
      const f = new FormData(form);
      const body = { provider, model: f.get('model').trim(), position: Number(f.get('position')), enabled: f.get('enabled') === 'on' };
      if (f.get('api_key').trim()) body.api_key = f.get('api_key').trim();
      try { await api('/admin/ai', body); toast('Saved'); adminAiProviders(); } catch (err) { result.textContent = err.message; }
    };
    form.querySelector('[data-check]').onclick = async () => {
      result.textContent = 'Checking…';
      try { result.textContent = (await api('/admin/ai/test', { provider })).message; } catch (err) { result.textContent = err.message; }
    };
    form.querySelector('[data-removekey]').onclick = async () => {
      if (!confirm('Remove this API key? The provider is switched off.')) return;
      try { await api('/admin/ai/' + provider, undefined, 'DELETE'); toast('Key removed'); adminAiProviders(); } catch (err) { toast(err.message); }
    };
  });
}

// ---------- Channels: the seller connects their own Facebook Page ----------
const FACEBOOK_RESULTS = {
  cancelled: 'Facebook connection was cancelled.',
  failed: 'Facebook did not finish the connection. Please try again.',
  expired: 'That Facebook login expired or was opened in another browser. Click Connect Facebook Page again.',
  nopages: 'No Page found. Choose at least one Page you manage when Facebook asks, then try again.',
};
// Test Messenger chat: one pretend customer, kept while the seller stays on the page.
let messengerTest = { sender: null, chat: [] };
const testChatHtml = () => messengerTest.chat.map(m => `<div class="bubble ${m.role === 'customer' ? 'customer' : ''}">${e(m.text)}</div>`).join('') ||
  '<div class="empty">Write a message as a customer, e.g. "hi" or "/catalog".</div>';
const CHAT_ICON = '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 0 1-12.2 7.5L3 21l2-5.8A8.4 8.4 0 1 1 21 11.5z"/><path d="m8 13 3-3 2.5 2.5L16.5 10"/></svg>';

async function channelsPage() {
  const fbInfo = await api('/portal/messenger');
  if (facebookResult && FACEBOOK_RESULTS[facebookResult]) setTimeout(() => toast(FACEBOOK_RESULTS[facebookResult]), 50);
  facebookResult = null;
  const modeLine = fbInfo.mode === 'live'
    ? 'The bot answers your Page messages automatically.'
    : 'Test mode: the bot prepares replies and you can see them below, but they are not sent to Facebook yet.';
  let main;
  if (fbInfo.choices) {
    main = `<h3>Choose the Page to connect</h3><form id="fbchoose">
      ${fbInfo.choices.map((p, i) => `<label class="inline pagechoice"><input type="radio" name="page_id" value="${e(p.id)}" ${i === 0 ? 'checked' : ''}> <strong>${e(p.name)}</strong> <small class="muted">ID ${e(p.id)}</small></label>`).join('')}
      <div class="chactions"><button id="fbconnect">Connect this Page</button><button type="button" class="secondary" id="fbcancel">Cancel</button></div></form>`;
  } else if (fbInfo.page) {
    main = `<dl class="methoddetails"><dt>Page</dt><dd>${e(fbInfo.page.page_name)}</dd><dt>Page ID</dt><dd>${e(fbInfo.page.page_id)}</dd>
      <dt>Connected</dt><dd>${e(new Date(fbInfo.page.connected_at).toLocaleString('en-GB'))}</dd></dl>
      <p class="muted">${e(modeLine)}</p>
      <div class="chactions"><button class="secondary" id="fbstart">Connect a different Page</button><button class="danger" id="fbdisconnect">Disconnect</button></div>`;
  } else if (fbInfo.facebook_ready) {
    main = `<p>Connect your shop's Facebook Page so the bot can answer customers on Messenger.</p>
      <ol class="chsteps"><li>Click the button and log in to Facebook.</li><li>Allow GrowUp AI to manage messages for your Page.</li><li>Choose the Page here. Done.</li></ol>
      <div class="chactions"><button id="fbstart">Connect Facebook Page</button></div>
      <p class="muted small chnote">You must be an admin of the Page. You can disconnect at any time.</p>`;
  } else {
    main = `<p class="notice warn">Facebook connection is not set up on this platform yet. The platform admin needs to add the Facebook app settings.</p>
      <p class="muted">Meanwhile, use <strong>Test Messenger</strong> below to see how the bot answers Messenger messages.</p>`;
  }
  shell(`<div class="channels">${heading('Channels', 'Connect your Facebook Page so the bot can answer on Messenger.')}
    <div class="chgrid"><div>
      <div class="card"><div class="chhead"><span class="chicon">${CHAT_ICON}</span><h2>Facebook Messenger</h2>${status(fbInfo.page ? (fbInfo.mode === 'live' ? 'connected' : 'test_mode') : 'not_connected')}</div>${main}</div>
      <div class="card"><h2>Is it safe?</h2><ul class="chsafety">
        <li>You log in on Facebook's own page. GrowUp AI never sees your Facebook password.</li>
        <li>GrowUp AI only gets permission to read and answer your Page's messages. You can remove it any time here, or in Facebook settings (Business integrations).</li>
        <li>The Page access key is stored encrypted on the server and is never shown in the browser.</li>
        <li>Every message from Facebook is checked with a signature, and each Page can belong to only one shop.</li></ul></div>
    </div>
    <div class="card chtest"><div class="chhead"><h2>Test Messenger</h2><button class="secondary compact" id="testnew">New test customer</button></div>
      <p class="muted small">Chat as a customer to see how the bot answers. It works like a real Messenger message, but nothing is sent to Facebook.</p>
      <div class="chat" id="testchat">${testChatHtml()}</div>
      <form class="compose" id="testcompose"><input name="text" maxlength="2000" placeholder="Write as a customer…" aria-label="Test message" required><button id="testsend">Send</button></form></div></div>
    <div class="card"><div class="chhead"><h2>Recent activity</h2><button class="secondary compact" id="events">Show messages and replies</button></div><div id="eventslist"></div></div>
    <p class="muted small">WhatsApp and Instagram are future channels.</p></div>`);
  const start = async () => {
    try { const { url } = await api('/portal/messenger/start', {}); location.assign(url); } catch (err) { toast(err.message); }
  };
  if ($('#fbstart')) $('#fbstart').onclick = start;
  if ($('#fbcancel')) $('#fbcancel').onclick = async () => { await api('/portal/messenger/cancel', {}); channelsPage(); };
  if ($('#fbchoose')) $('#fbchoose').onsubmit = async ev => {
    ev.preventDefault();
    $('#fbconnect').disabled = true;
    try { await api('/portal/messenger/connect', { page_id: new FormData(ev.target).get('page_id') }); toast('Facebook Page connected'); channelsPage(); }
    catch (err) { toast(err.message); $('#fbconnect').disabled = false; }
  };
  if ($('#fbdisconnect')) $('#fbdisconnect').onclick = async () => {
    if (!confirm(`Disconnect ${fbInfo.page.page_name}? The bot will stop answering this Page's messages.`)) return;
    try { await api('/portal/messenger', undefined, 'DELETE'); toast('Facebook Page disconnected'); channelsPage(); } catch (err) { toast(err.message); }
  };
  const testChat = () => { $('#testchat').innerHTML = testChatHtml(); $('#testchat').scrollTop = 99999; };
  $('#testchat').scrollTop = 99999;
  $('#testnew').onclick = () => { messengerTest = { sender: null, chat: [] }; testChat(); toast('New test customer'); };
  $('#testcompose').onsubmit = async ev => {
    ev.preventDefault();
    const input = ev.target.elements.text, text = input.value.trim();
    if (!text) return;
    messengerTest.chat.push({ role: 'customer', text }); input.value = ''; testChat();
    $('#testsend').disabled = true;
    try {
      const r = await api('/portal/messenger/test', { text, ...(messengerTest.sender ? { sender_id: messengerTest.sender } : {}) });
      messengerTest.sender = r.sender_id;
      messengerTest.chat.push({ role: 'bot', text: r.reply ?? (r.inbox_status === 'done'
        ? '(No reply: the bot stays quiet here, e.g. after a handoff to the seller.)'
        : `(No reply yet. Message status: ${r.inbox_status})`) });
    } catch (err) { messengerTest.chat.push({ role: 'bot', text: `(Error: ${err.message})` }); }
    testChat(); $('#testsend').disabled = false; input.focus();
  };
  if ($('#events')) $('#events').onclick = async () => {
    try {
      const [{ inbox }, { outbox }] = await Promise.all([api('/api/messenger/inbox'), api('/api/messenger/outbox')]);
      $('#eventslist').innerHTML = `<p class="muted">Messages received: ${inbox.length} · Replies: ${outbox.length}</p>` +
        (inbox.length ? table(['Customer wrote', 'Status'], inbox.slice(0, 10).map(i => `<tr><td>${e(i.event.text)}</td><td>${status(i.status)}${i.event.test ? ' ' + status('test') : ''}</td></tr>`)) : '') +
        (outbox.length ? table(['Bot reply', 'Status'], outbox.slice(0, 10).map(o => `<tr><td class="replytext">${e(o.text)}</td><td>${status(o.status)}</td></tr>`)) : '');
    } catch (err) { toast(err.message); }
  };
}

async function adminMessenger() {
  const m = await api('/admin/messenger');
  shell(heading('Messenger', 'Facebook app settings and the Pages sellers have connected.') +
    `<div class="card"><div class="row"><h2>Facebook app</h2>${status(m.facebook_ready ? 'ready' : 'not_set_up')}</div>
      ${m.facebook_ready ? `<p>Sellers can connect their Pages. Mode: <strong>${m.mode === 'live' ? 'live (replies are sent)' : 'test (replies are saved, not sent)'}</strong>.</p>`
        : '<p class="notice warn">Set MESSENGER_APP_ID, MESSENGER_APP_SECRET, MESSENGER_VERIFY_TOKEN and MESSENGER_GRAPH_VERSION in the hosting settings, then redeploy. See docs/MESSENGER.md.</p>'}
      <dl class="methoddetails"><dt>Webhook callback URL</dt><dd>${e(m.webhook_url)}</dd><dt>Valid OAuth redirect URI</dt><dd>${e(m.redirect_url)}</dd></dl>
      <p class="muted">Paste these two addresses into the Meta app dashboard (Messenger webhooks, and Facebook Login settings).</p></div>
    <div class="card"><h2>Connected Pages</h2>
      ${table(['Shop', 'Page', 'Page ID', 'Connected', ''], m.pages.map(p => `<tr><td><strong>${e(p.shop)}</strong></td><td>${e(p.page_name)}</td><td>${e(p.page_id)}</td>
        <td>${e(new Date(p.connected_at).toLocaleDateString('en-GB'))}</td><td class="actions"><button class="danger" data-fbremove="${e(p.tenant_id)}">Disconnect</button></td></tr>`))}</div>`);
  $$('[data-fbremove]').forEach(b => { b.onclick = async () => {
    const p = m.pages.find(x => x.tenant_id === b.dataset.fbremove);
    if (!confirm(`Disconnect ${p.page_name} from ${p.shop}?`)) return;
    try { await api('/admin/messenger/' + p.tenant_id, undefined, 'DELETE'); toast('Page disconnected'); adminMessenger(); } catch (err) { toast(err.message); }
  }; });
}

// Details of one payment method, as sellers see them.
function methodDetails(m) {
  const rows = m.kind === 'bank'
    ? [['Bank', m.name], ['Account name', m.account_name], ['Account number', m.account_number], ['Branch', m.branch], ['District', m.district]]
    : [['Method', m.name], ['Account number', m.account_number], ...(m.account_name ? [['Account name', m.account_name]] : [])];
  return `<dl class="methoddetails">${rows.map(([k, v]) => `<dt>${e(k)}</dt><dd>${e(v)}</dd>`).join('')}</dl>` +
    (m.note ? `<p class="notice methodnote"><strong>Note:</strong> ${e(m.note)}</p>` : '');
}

async function adminPlans() {
  const { plans } = await api('/admin/plans');
  const today = new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 10); // Dhaka date
  const price = v => v.price_minor ? `${money(v.price_minor)} / ${v.days} days` : 'Free';
  const summary = v => `${price(v)} · ${v.ai_replies.toLocaleString('en')} AI replies a month`;
  shell(heading('Plans', 'Prices, AI reply limits and features of the subscription plans. Changes can start today or on a later date.') +
    `<div class="card"><div class="row"><h2>Plans</h2><button id="addplan">+ Add a new plan</button></div>
    <div id="planeditor"></div>
    ${table(['Plan', 'Now', 'Scheduled changes', 'Paying sellers', 'For sale', ''], plans.map(p => `<tr>
      <td><strong>${e(p.current?.name || p.scheduled[0]?.name || p.id)}</strong><br><small>${e(p.id)} · position ${p.position}</small>${p.featured ? '<br><span class="pill pill-on">Most popular</span>' : ''}</td>
      <td class="wrapcell">${p.current ? `${e(summary(p.current))}<br><small>since ${p.current.effective_from ? date(p.current.effective_from) : 'the start'}</small>` : '<small>Starts later</small>'}</td>
      <td class="wrapcell">${p.scheduled.length ? p.scheduled.map(v => `<div class="scheduled"><strong>From ${date(v.effective_from)}</strong>: ${v.name !== p.current?.name ? `${e(v.name)}, ` : ''}${e(summary(v))} <button class="link" data-cancelchange="${e(p.id)}|${e(v.id)}">Cancel</button></div>`).join('') : '—'}</td>
      <td>${p.active_subscribers ?? '—'}</td>
      <td>${status(p.archived ? 'hidden' : 'shown')}</td>
      <td class="actions"><button class="secondary" data-editplan="${e(p.id)}">Change</button><button class="secondary" data-plansettings="${e(p.id)}">Settings</button></td></tr>`))}
    <div class="notice"><strong>How changes apply:</strong> the price and number of days apply to payments made from the start date; sellers keep the time they already paid for.
    The AI reply limit and features apply to everyone on the plan from the start date. Sellers see an upcoming price change on their Subscription page.</div></div>`);

  const featuresText = v => (v?.features || []).join('\n');
  const form = (p) => {
    const v = p ? (p.scheduled.at(-1) || p.current) : null;
    const free = p?.id === 'free';
    $('#planeditor').innerHTML = `<form id="planform2" class="card replyform"><h3>${p ? `Change ${e(v?.name || p.id)}` : 'New plan'}</h3>
      <div class="formgrid">
        <div><label for="pl-name">Plan name</label><input id="pl-name" name="name" required minlength="2" maxlength="40" value="${e(v?.name || '')}" placeholder="e.g. Business"></div>
        <div><label for="pl-price">Price (taka)</label><input id="pl-price" name="price" type="number" min="${free ? 0 : 1}" max="1000000" step="1" required ${free ? 'readonly' : ''} value="${v ? v.price_minor / 100 : ''}"></div>
        <div><label for="pl-days">Days per payment</label><input id="pl-days" name="days" type="number" min="1" max="366" required ${free ? 'readonly' : ''} value="${v?.days ?? 30}"></div>
        <div><label for="pl-ai">AI replies per month</label><input id="pl-ai" name="ai_replies" type="number" min="0" max="1000000" required value="${v?.ai_replies ?? ''}"></div>
        <div class="full"><label for="pl-features">Features (one per line, at most 8)</label><textarea id="pl-features" name="features" rows="4" maxlength="800">${e(featuresText(v))}</textarea></div>
        <div><label for="pl-start">Starts on</label><input id="pl-start" name="starts_on" type="date" min="${today}" value="${today}" required>
          <small class="muted">Today means right now. A later date starts at midnight (Bangladesh time).</small></div>
      </div>
      ${free ? '<p class="muted">The Free plan always costs nothing; you can change its name, AI replies and features.</p>' : ''}
      <div id="planerror" class="formerror" role="alert"></div>
      <div class="row"><button type="button" class="secondary" id="plancancel">Cancel</button><button>${p ? 'Save change' : 'Add plan'}</button></div></form>`;
    $('#plancancel').onclick = () => { $('#planeditor').innerHTML = ''; };
    $('#planform2').onsubmit = async ev => {
      ev.preventDefault();
      const f = Object.fromEntries(new FormData(ev.target));
      const body = { name: f.name, ai_replies: Number(f.ai_replies), features: String(f.features || '').split('\n').map(x => x.trim()).filter(Boolean),
        starts_on: f.starts_on === today ? '' : f.starts_on };
      if (!free) Object.assign(body, { price_minor: Math.round(Number(f.price) * 100), days: Number(f.days) });
      const when = body.starts_on ? `from ${date(Date.parse(body.starts_on + 'T00:00:00+06:00'))}` : 'now';
      if (p && !confirm(`Apply this change to ${v?.name || p.id} ${when}?`)) return;
      try {
        await api(p ? `/admin/plans/${p.id}` : '/admin/plans', body);
        toast(p ? `Plan change saved (${when})` : 'Plan added'); adminPlans();
      } catch (err) { $('#planerror').textContent = err.message; }
    };
    $('#pl-name').focus();
  };
  const settings = (p) => {
    $('#planeditor').innerHTML = `<form id="plansettings" class="card replyform"><h3>Settings: ${e(p.current?.name || p.id)}</h3>
      <div class="formgrid">
        <div><label for="ps-pos">Position in the list</label><input id="ps-pos" name="position" type="number" min="1" max="99" value="${p.position}"></div>
        <label class="inline full"><input type="checkbox" name="featured" ${p.featured ? 'checked' : ''}> Mark as "Most popular"</label>
        ${p.id === 'free' ? '' : `<label class="inline full"><input type="checkbox" name="shown" ${p.archived ? '' : 'checked'}> Show to sellers (hidden plans cannot be bought; sellers already on it keep it until it ends)</label>`}
      </div>
      <div id="planerror" class="formerror" role="alert"></div>
      <div class="row"><button type="button" class="secondary" id="plancancel">Cancel</button><button>Save settings</button></div></form>`;
    $('#plancancel').onclick = () => { $('#planeditor').innerHTML = ''; };
    $('#plansettings').onsubmit = async ev => {
      ev.preventDefault();
      const f = new FormData(ev.target);
      const body = { position: Number(f.get('position')), featured: f.get('featured') === 'on' };
      if (p.id !== 'free') body.archived = f.get('shown') !== 'on';
      try { await api(`/admin/plans/${p.id}/settings`, body); toast('Plan settings saved'); adminPlans(); }
      catch (err) { $('#planerror').textContent = err.message; }
    };
  };
  $('#addplan').onclick = () => form(null);
  $$('[data-editplan]').forEach(b => { b.onclick = () => form(plans.find(p => p.id === b.dataset.editplan)); });
  $$('[data-plansettings]').forEach(b => { b.onclick = () => settings(plans.find(p => p.id === b.dataset.plansettings)); });
  $$('[data-cancelchange]').forEach(b => { b.onclick = async () => {
    const [planId, versionId] = b.dataset.cancelchange.split('|');
    if (!confirm('Cancel this scheduled change?')) return;
    try { await api(`/admin/plans/${planId}/changes/${versionId}`, undefined, 'DELETE'); toast('Scheduled change cancelled'); adminPlans(); } catch (err) { toast(err.message); }
  }; });
}

async function adminInquiries() {
  const { inquiries, counts, email_ready: emailReady } = await api('/admin/inquiries' + (inquiryFilter === 'all' ? '' : `?status=${inquiryFilter}`));
  const when = iso => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const label = s => s === 'all' ? 'All' : `${s[0].toUpperCase()}${s.slice(1)} (${counts[s] || 0})`;
  shell(heading('Inquiries', 'Messages from the contact form on the website. Your reply is sent to the sender by email.') +
    (emailReady ? '' : '<div class="notice warn">Sending email is not set up (SMTP_USER and SMTP_PASS), so replies cannot be sent yet.</div>') +
    `<div class="card"><div class="row"><h2>Messages</h2><div class="row">${['new', 'replied', 'closed', 'all'].map(s =>
      `<button class="${s === inquiryFilter ? '' : 'secondary'}" data-ifilter="${s}">${e(label(s))}</button>`).join('')}</div></div>
    ${table(['Received', 'Name', 'Email', 'Message', 'Status', ''], inquiries.map(i => `<tr>
      <td>${e(when(i.created_at))}</td><td><strong>${e(i.name)}</strong></td><td>${e(i.email)}</td>
      <td class="replytext">${e(i.message.length > 90 ? i.message.slice(0, 90) + '…' : i.message)}</td><td>${status(i.status)}</td>
      <td class="actions"><button class="secondary" data-openinq="${e(i.id)}">Open</button></td></tr>`))}</div>
    <div id="inqdetail"></div>`);
  $$('[data-ifilter]').forEach(b => { b.onclick = () => { inquiryFilter = b.dataset.ifilter; inquiryOpen = null; adminInquiries(); }; });
  $$('[data-openinq]').forEach(b => { b.onclick = () => { inquiryOpen = b.dataset.openinq; showInquiry(); }; });
  if (inquiryOpen) showInquiry();

  async function showInquiry() {
    let i;
    try { ({ inquiry: i } = await api(`/admin/inquiries/${inquiryOpen}`)); } catch (err) { inquiryOpen = null; toast(err.message); return; }
    $('#inqdetail').innerHTML = `<div class="card inquiry"><div class="row"><h2>${e(i.name)}</h2>${status(i.status)}</div>
      <p><a href="mailto:${e(i.email)}">${e(i.email)}</a> · ${e(when(i.created_at))}</p>
      <div class="inqmsg">${e(i.message)}</div>
      ${i.replies.map(r => `<div class="inqreply"><small>Your reply · ${e(when(r.at))}</small><div>${e(r.text)}</div></div>`).join('')}
      <form id="inqreplyform"><label for="inq-reply">Reply by email to ${e(i.email)}</label>
        <textarea id="inq-reply" name="message" rows="5" minlength="2" maxlength="4000" required ${emailReady ? '' : 'disabled'}></textarea>
        <div id="inqerror" class="formerror" role="alert"></div>
        <div class="row"><div class="row">
          <button class="secondary" type="button" id="inqstatus">${i.status === 'closed' ? 'Reopen' : 'Mark closed'}</button>
          <button class="danger" type="button" id="inqdelete">Delete</button></div>
          <button ${emailReady ? '' : 'disabled'}>Send reply</button></div>
      </form></div>`;
    $('#inqdetail').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('#inqreplyform').onsubmit = async ev => {
      ev.preventDefault();
      const message = new FormData(ev.target).get('message').trim();
      if (!confirm(`Send this reply to ${i.email}?`)) return;
      try { await api(`/admin/inquiries/${i.id}/reply`, { message }); toast('Reply sent by email'); adminInquiries(); }
      catch (err) { $('#inqerror').textContent = err.message; }
    };
    $('#inqstatus').onclick = async () => {
      try { await api(`/admin/inquiries/${i.id}/status`, { status: i.status === 'closed' ? (i.replies.length ? 'replied' : 'new') : 'closed' }); adminInquiries(); }
      catch (err) { toast(err.message); }
    };
    $('#inqdelete').onclick = async () => {
      if (!confirm(`Delete the message from ${i.name}? This cannot be undone.`)) return;
      try { await api(`/admin/inquiries/${i.id}`, undefined, 'DELETE'); inquiryOpen = null; toast('Inquiry deleted'); adminInquiries(); }
      catch (err) { toast(err.message); }
    };
  }
}

async function adminPaymentMethods() {
  const { methods } = await api('/admin/payment-methods');
  const where = m => m.kind === 'bank' ? `${e(m.account_name)}<br><small>${e(m.branch)}, ${e(m.district)}</small>` : e(m.account_name || '—');
  shell(heading('Payment methods', 'How sellers can pay for a plan. Sellers see the details and the note when they choose a method.') +
    `<div class="card"><div class="row"><h2>Methods</h2><div class="row"><button class="secondary" id="addbank">+ Add bank account</button><button id="addmobile">+ Add mobile banking</button></div></div>
    <div id="methodeditor"></div>
    ${table(['Type', 'Name', 'Account number', 'Account name / branch', 'Note', 'Shown to sellers', ''], methods.map(m =>
      `<tr><td>${m.kind === 'bank' ? 'Bank' : 'Mobile banking'}</td><td><strong>${e(m.name)}</strong></td><td>${e(m.account_number)}</td><td>${where(m)}</td><td class="replytext">${e(m.note || '—')}</td><td>${status(m.active ? 'shown' : 'hidden')}</td>
      <td class="actions"><button class="secondary" data-editmethod="${e(m.id)}">Edit</button><button class="danger" data-delmethod="${e(m.id)}">Delete</button></td></tr>`))}
    <p class="muted">Deleting or editing a method does not change payments already submitted.</p></div>`);

  const form = (m) => {
    const bank = m.kind === 'bank';
    $('#methodeditor').innerHTML = `<form id="methodform" class="card replyform"><h3>${m.id ? 'Edit' : 'New'} ${bank ? 'bank account' : 'mobile banking method'}</h3>
      <div class="formgrid">
      ${bank ? `
        <div><label for="pm-name">Bank name</label><input id="pm-name" name="name" required maxlength="100" placeholder="e.g. Dutch-Bangla Bank" value="${e(m.name || '')}"></div>
        <div><label for="pm-aname">Account name</label><input id="pm-aname" name="account_name" required maxlength="100" value="${e(m.account_name || '')}"></div>
        <div><label for="pm-number">Account number</label><input id="pm-number" name="account_number" required maxlength="34" value="${e(m.account_number || '')}"></div>
        <div><label for="pm-branch">Branch name</label><input id="pm-branch" name="branch" required maxlength="100" value="${e(m.branch || '')}"></div>
        <div><label for="pm-district">District</label><input id="pm-district" name="district" required maxlength="60" value="${e(m.district || '')}"></div>` : `
        <div><label for="pm-name">Method name</label><input id="pm-name" name="name" required maxlength="60" list="mobilenames" placeholder="bKash, Nagad, Rocket…" value="${e(m.name || '')}">
          <datalist id="mobilenames"><option value="bKash"><option value="Nagad"><option value="Rocket"><option value="Upay"><option value="Tap"><option value="OK Wallet"></datalist></div>
        <div><label for="pm-number">Account number</label><input id="pm-number" name="account_number" required maxlength="25" inputmode="tel" placeholder="01XXXXXXXXX" value="${e(m.account_number || '')}"></div>
        <div><label for="pm-aname">Account name (optional)</label><input id="pm-aname" name="account_name" maxlength="100" value="${e(m.account_name || '')}"></div>`}
      <div class="full"><label for="pm-note">Note for sellers (optional)</label><textarea id="pm-note" name="note" rows="3" maxlength="500" placeholder="e.g. Use Send Money, not Cash Out. Write your shop name in the reference.">${e(m.note || '')}</textarea></div>
      <label class="inline full"><input type="checkbox" name="active" ${m.active === false ? '' : 'checked'}> Show this method to sellers</label>
      </div>
      <div id="methoderror" class="formerror" role="alert"></div>
      <div class="row"><button type="button" class="secondary" id="methodcancel">Cancel</button><button>Save payment method</button></div></form>`;
    $('#methodcancel').onclick = () => { $('#methodeditor').innerHTML = ''; };
    $('#methodform').onsubmit = async ev => {
      ev.preventDefault();
      const f = Object.fromEntries(new FormData(ev.target));
      const body = { kind: m.kind, name: f.name, account_number: f.account_number, account_name: f.account_name || '', note: f.note || '', active: Boolean(f.active) };
      if (bank) Object.assign(body, { branch: f.branch, district: f.district });
      if (m.id) body.id = m.id;
      try { await api('/admin/payment-methods', body); toast('Payment method saved'); adminPaymentMethods(); }
      catch (err) { $('#methoderror').textContent = err.message; }
    };
    $('#pm-name').focus();
  };
  $('#addmobile').onclick = () => form({ kind: 'mobile' });
  $('#addbank').onclick = () => form({ kind: 'bank' });
  $$('[data-editmethod]').forEach(b => { b.onclick = () => form(methods.find(m => m.id === b.dataset.editmethod)); });
  $$('[data-delmethod]').forEach(b => { b.onclick = async () => {
    const m = methods.find(x => x.id === b.dataset.delmethod);
    if (!confirm(`Delete ${m.name}? Sellers will no longer see it. Past payments are not changed.`)) return;
    try { await api('/admin/payment-methods/' + m.id, undefined, 'DELETE'); toast('Payment method deleted'); adminPaymentMethods(); } catch (err) { toast(err.message); }
  }; });
}

api('/auth/me').then(u => { user = u; page = pageFromUrl(); return load(); }).catch(() => { user = null; showFromUrl(); });
