/**
 * Public legal pages: Privacy Policy, Terms of Service and Data Deletion instructions.
 * Meta asks for these URLs before an app can go live. The contact address comes from SUPPORT_EMAIL.
 * Keep the text in step with what the code really does (what is stored, encrypted and sent to AI services).
 */
const LAST_UPDATED = '25 December 2026';
const esc = x => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** A usable public contact address, or null. */
export function supportEmail(env = {}) {
  const email = String(env.SUPPORT_EMAIL || '').trim();
  return /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[a-z]{2,}$/i.test(email) ? email : null;
}

const contact = email => email
  ? `<a href="mailto:${esc(email)}">${esc(email)}</a>`
  : 'the support email address shown on this page once it is set (it is being set up)';

function privacy(email) {
  return `
<h1>Privacy Policy</h1>
<p class="muted">Last updated: ${LAST_UPDATED}</p>
<div class="legalsummary" lang="bn"><strong>সংক্ষেপে:</strong> GrowUp AI ছোট অনলাইন দোকানকে ক্রেতার মেসেজের উত্তর দিতে ও অর্ডার সামলাতে সাহায্য করে। ক্রেতার মেসেজ, নাম, ফোন ও ঠিকানা এনক্রিপ্ট করে রাখা হয় এবং শুধু সেই দোকানের বিক্রেতা দেখতে পান। AI ব্যবহার করলে ফোন নম্বর ও ইমেইল লুকিয়ে পাঠানো হয়। আমরা কোনো তথ্য বিক্রি করি না। তথ্য মুছতে চাইলে <a href="/data-deletion">এই পাতা</a> দেখুন।</div>

<h2>1. Who we are</h2>
<p>GrowUp AI is an online service that helps small shops in Bangladesh answer customer messages, suggest products and take order requests, through the shop's Facebook Page and the GrowUp AI website. In this policy "we" means the GrowUp AI platform, "seller" means a shop that uses GrowUp AI, and "customer" means a person who writes to a seller's shop. Contact: ${contact(email)}.</p>

<h2>2. Information we collect</h2>
<ul>
  <li><strong>Seller accounts:</strong> name, email address and password. Passwords are stored only as a salted hash, never as plain text. We also keep the shop's details, products, prices, stock and product pictures that the seller adds.</li>
  <li><strong>Subscription payments:</strong> the plan, the payment method, the transaction ID and the number or account the seller paid from. The payer's number or account is stored encrypted.</li>
  <li><strong>Facebook Page connection:</strong> when a seller connects a Facebook Page, we receive the Page's ID and name and a Page access token, which is stored encrypted. The seller logs in on Facebook's own site; we never see their Facebook password. The short-lived Facebook user token is used once to list the seller's Pages and is not stored.</li>
  <li><strong>Customer messages:</strong> when a customer writes to a connected Page or a shop's chat, we receive the message text and the Facebook sender ID that Facebook gives for that Page. If the customer places an order request, we also keep the name, phone number and delivery address they give. Message text, sender IDs and customer details are stored encrypted.</li>
  <li><strong>Security information:</strong> IP addresses and basic request details are used to limit repeated sign-in attempts and to keep the service safe. Login sessions are kept in a secure cookie.</li>
</ul>

<h2>3. How we use information</h2>
<ul>
  <li>To answer customers' messages for the seller, suggest products from the seller's own list and prepare order requests for the seller to approve.</li>
  <li>To show sellers their messages, customers, orders and settings.</li>
  <li>To run seller accounts: sign-in, password-reset emails and subscription payments.</li>
  <li>To keep the service secure and prevent abuse.</li>
</ul>
<p>We do not sell personal information and we do not use it for advertising.</p>

<h2>4. AI services</h2>
<p>If the platform uses an AI service and the seller has the AI assistant switched on, the customer's messages, the seller's product list and the seller's own replies are sent to that AI service so it can write a reply. The AI service can be Anthropic (Claude), OpenAI (ChatGPT), Google (Gemini) or Groq, as chosen by the platform administrator. Before anything is sent, phone numbers and email addresses are replaced with placeholders. Names and delivery addresses may be sent, because they are part of an order. Prices, stock and orders are always checked by our own system against the seller's product list; the AI cannot change them. These services process the data under their own terms.</p>

<h2>5. Who we share information with</h2>
<ul>
  <li><strong>The seller</strong> whose Page or shop the customer contacted. Each seller sees only their own shop's data.</li>
  <li><strong>Service providers</strong> that run the service for us: Vercel (hosting), Supabase (database), Google (email for password resets), the AI services listed above, and Meta (to receive and deliver Messenger messages).</li>
  <li><strong>Authorities</strong>, if the law requires it.</li>
</ul>

<h2>6. How we protect information</h2>
<p>Connections use HTTPS. Customer messages, customer details, Facebook sender IDs, Page access tokens, payment details and AI service keys are encrypted with AES-256-GCM before they are stored. Each seller can reach only their own shop's data. No system is perfectly secure, but we work to protect your information.</p>

<h2>7. How long we keep information</h2>
<p>We keep information while the seller's account is active and as long as needed to provide the service. When a seller disconnects a Facebook Page, its access token is deleted at once. Information is deleted on request as described on the <a href="/data-deletion">Data Deletion</a> page.</p>

<h2>8. Your choices</h2>
<p>You can ask to see, correct or delete your information by writing to ${contact(email)}. Customers can also ask the seller they wrote to. Sellers can disconnect their Facebook Page at any time from Channels → Disconnect.</p>

<h2>9. Children</h2>
<p>GrowUp AI is not meant for children under 13, and we do not knowingly collect their information.</p>

<h2>10. Changes</h2>
<p>We may update this policy. The date at the top shows the latest version.</p>`;
}

function terms(email) {
  return `
<h1>Terms of Service</h1>
<p class="muted">Last updated: ${LAST_UPDATED}</p>
<div class="legalsummary" lang="bn"><strong>সংক্ষেপে:</strong> GrowUp AI ব্যবহার করে বিক্রেতারা ক্রেতার মেসেজের উত্তর ও অর্ডার সামলান। প্রোডাক্ট, দাম ও অর্ডার ঠিক রাখা বিক্রেতার দায়িত্ব; প্রতিটি অর্ডার বিক্রেতা অনুমোদন করেন। ফেসবুক ও দেশের আইন মেনে চলতে হবে।</div>

<h2>1. The service</h2>
<p>GrowUp AI lets sellers answer customer messages on their Facebook Page and website chat, with rule-based replies and, if switched on, an AI assistant. Customers can ask about products and send order requests, which the seller approves or declines.</p>

<h2>2. Seller responsibilities</h2>
<ul>
  <li>Keep your products, prices, stock and delivery charges correct. The assistant answers from the information you add.</li>
  <li>Check and approve each order request, and follow up on conversations passed to you.</li>
  <li>Connect only Facebook Pages you are allowed to manage, and follow Meta's terms and policies and the laws of Bangladesh.</li>
  <li>Keep your password safe. You are responsible for activity in your account.</li>
  <li>Do not use the service for illegal products, spam, fraud or misleading messages.</li>
</ul>

<h2>3. Automated and AI replies</h2>
<p>Replies may be written automatically. We work to keep them accurate, and prices and orders are always checked against your product list, but automated replies can still be wrong or incomplete. Orders are requests until you approve them.</p>

<h2>4. Plans and payments</h2>
<p>The Free plan costs nothing. Paid plans are paid by mobile banking or bank transfer and start after the payment is verified. Plan prices and limits are shown on the Subscription page and may change from a stated date; time you have already paid for is not changed. For payment problems, contact ${contact(email)}.</p>

<h2>5. Availability</h2>
<p>We aim to keep the service running but cannot promise it will always be available or free of errors. Features that depend on Meta or AI services may change or stop when those services change.</p>

<h2>6. Suspension and ending</h2>
<p>We may suspend accounts that break these terms or put customers or the service at risk. You may stop using the service at any time and ask us to delete your data.</p>

<h2>7. Liability</h2>
<p>To the extent the law allows, GrowUp AI is not liable for lost sales, indirect losses, or problems caused by incorrect product information, third-party services or misuse of an account.</p>

<h2>8. Changes and law</h2>
<p>We may update these terms; the date above shows the latest version. These terms are governed by the laws of Bangladesh. Questions: ${contact(email)}.</p>`;
}

function deletion(email) {
  return `
<h1>Data Deletion</h1>
<p class="muted">Last updated: ${LAST_UPDATED}</p>
<div class="legalsummary" lang="bn"><strong>সংক্ষেপে:</strong> বিক্রেতা Channels → Disconnect চাপলে ফেসবুক পেজের টোকেন সঙ্গে সঙ্গে মুছে যায়। অ্যাকাউন্ট বা মেসেজ-অর্ডারের তথ্য মুছতে ${email ? `<a href="mailto:${esc(email)}">${esc(email)}</a>` : 'সাপোর্ট ইমেইলে'} লিখুন; ৩০ দিনের মধ্যে মুছে ইমেইলে জানানো হবে।</div>

<h2>Sellers</h2>
<ol>
  <li><strong>Disconnect your Facebook Page:</strong> sign in, open <strong>Channels</strong> and press <strong>Disconnect</strong>. The Page access token is deleted at once and the Page stops sending messages to GrowUp AI.</li>
  <li><strong>Delete your account and data:</strong> write to ${contact(email)} from your account's email address with the subject <em>"Delete my GrowUp AI account"</em>. We delete your account, shop, products, pictures, messages, customers and orders within 30 days and confirm by email.</li>
</ol>

<h2>Customers who wrote to a shop</h2>
<p>Write to ${contact(email)} with the shop's or Page's name and the name you use on Facebook (and, if you can, the date you wrote). We delete your messages, Facebook sender ID and order details for that shop within 30 days and confirm by email. You can also ask the seller directly.</p>

<h2>Remove GrowUp AI from Facebook</h2>
<p>On Facebook, go to <strong>Settings &amp; privacy → Settings → Business integrations</strong> (or <strong>Apps and websites</strong>), choose GrowUp AI and remove it. This stops GrowUp AI from using your Facebook connection. To delete information we already hold, also send the email above.</p>`;
}

const PAGES = {
  '/privacy': ['Privacy Policy', privacy],
  '/terms': ['Terms of Service', terms],
  '/data-deletion': ['Data Deletion', deletion],
};

export const isLegalPage = path => Object.hasOwn(PAGES, path);

/** The full HTML page for a legal route, or null. `email` is the support address (admin setting, else SUPPORT_EMAIL). */
export function legalPage(path, { email: given = null } = {}) {
  const page = PAGES[path];
  if (!page) return null;
  const [title, body] = page;
  const email = supportEmail({ SUPPORT_EMAIL: given });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · GrowUp AI</title><link rel="stylesheet" href="/style.css"></head>
<body class="legalpage"><header class="legalhead"><a href="/" class="legallogo">GrowUp <b>AI</b></a></header>
<main class="legal">${body(email)}
<h2>Contact</h2><p>GrowUp AI · ${contact(email)}</p></main>
<footer class="footer"><a href="/privacy">Privacy Policy</a> · <a href="/terms">Terms of Service</a> · <a href="/data-deletion">Data Deletion</a><br>Copyright © ${new Date().getFullYear()} GrowUp AI. All rights reserved.</footer>
</body></html>`;
}
