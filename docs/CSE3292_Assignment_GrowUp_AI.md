# CSE 3292 — Web Development Fundamentals Assignment

**Full Marks:** 10

- **Student Name:** [Your name]
- **Student ID:** [Your ID]
- **Project Title:** GrowUp AI — Bangla/English Shop Chatbot with Seller Portal
- **Tech Stack Used:** HTML5, CSS3 (Grid + Flexbox), Vanilla JavaScript (`fetch` API), Node.js 22 (built-in `http` server, ES modules), PostgreSQL (Supabase in production, PGlite locally), AI replies through Claude, ChatGPT, Gemini or Groq (the admin chooses), Facebook Messenger (Graph API), Gmail SMTP for email, Cloudflare Turnstile captcha, deployed on Vercel
- **GitHub Project Link:** [github.com/rahid-potential/growup-ai-bot](https://github.com/rahid-potential/growup-ai-bot)

All examples below use the **Products** feature of the seller portal: a seller adds, lists, edits, marks available or unavailable, and deletes products, and the chatbot uses this catalogue to answer customers.

Other features of the project: an AI moderator that chats with customers and takes orders (prices always come from the database), seller **Offers** (discounts, coupon codes, free delivery), editable **Bot replies** and keyword replies, a switch to turn all bot replies off or take over one chat, Facebook Page connection, plans and payments, a website contact form whose messages the admin answers by email, and Privacy Policy, Terms and Data Deletion pages.

---

## 1. HTML (2 Marks)

### A. File Location in Your Project

`web/index.html` (page shell, line 1) and `web/app.js` (Lines 770–786, function `edit()`, which builds the Add/Edit product form). The app is a single-page app: `index.html` holds an empty `<div id="app">`, and JavaScript renders each screen's HTML into it.

### B. Form Input Fields Used in Your Project

| Input Name | Input Type | Purpose in Project |
| --- | --- | --- |
| `sku` | `<input>` (text, required) | Unique product code, e.g. `TSHIRT-RED-M`; read-only when editing an existing product |
| `name` | `<input>` (text, required) | Product name the chatbot shows to customers |
| `variant` | `<input>` (text, required) | Size or colour variant, e.g. `Red / M` |
| `price` | `<input>` (text, required) | Price in BDT; converted to poisha (`price_minor`) before saving |
| `stock` | `<input>` (text, required) | Units in stock; reduced when the seller accepts an order |
| `keywords` | `<input>` (text, optional) | Comma-separated search words (English, Bangla, Banglish) the bot matches |
| `imagefile` | `<input type="file">` | Product picture (JPEG, PNG or WebP) |
| Save product | `<button>` (submit) | Submits the form, which sends `POST /api/products` |

### C. HTML Form Code

The HTML that `edit()` renders for "+ Add product":

```html
<!-- Page shell: web/index.html -->
<body><div id="app"></div><div id="toast" role="status"></div></body>

<!-- Add product form, rendered by edit() in web/app.js -->
<div class="card"><h2>Add product</h2>
  <form id="product" class="formgrid">
    <div><label for="f-sku">SKU</label><input id="f-sku" name="sku" required></div>
    <div><label for="f-name">Name</label><input id="f-name" name="name" required></div>
    <div><label for="f-variant">Variant</label><input id="f-variant" name="variant" required></div>
    <div><label for="f-price">Price (BDT)</label><input id="f-price" name="price" required></div>
    <div><label for="f-stock">Stock</label><input id="f-stock" name="stock" value="0" required></div>
    <div><label for="f-keywords">Search keywords (comma separated)</label><input id="f-keywords" name="keywords"></div>
    <button class="full">Save product</button>
  </form>
</div>
```

---

## 2. CSS (2 Marks)

### A. File Location in Your Project

`web/style.css` (Lines 1–5 colour variables, Lines 34–50 page layout, Lines 81–82 form layout, Lines 157–158 mobile layout)

### B. Layout Method Used

**CSS Grid + Flexbox, no framework.** CSS Grid places the seller portal's sidebar and main area side by side (`.shell`), the dashboard metric cards in four columns (`.grid`), and the product form fields in two columns (`.formgrid`). Flexbox aligns the sidebar menu vertically and spaces headings, buttons and inputs in a row (`.row`, `justify-content: space-between`). A media query below 850px switches the page to a single column for phones.

### C. CSS Code

```css
:root {
  --ink: #182b27; --bg: #f5f7f6; --card: #ffffff; --line: #e1e8e3;
  --brand: #087f62; --brand-dark: #10392d;
}
.shell { display: grid; grid-template-columns: 240px 1fr; min-height: 100vh }
aside { background: #102f27; color: #d9ebe4; padding: 24px 16px;
        display: flex; flex-direction: column; gap: 6px }
header { height: 70px; background: #fff; display: flex; align-items: center;
         justify-content: space-between; padding: 0 30px }
.row { display: flex; align-items: center; justify-content: space-between;
       gap: 12px; flex-wrap: wrap }
.grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 16px }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 14px;
        padding: 22px; margin-bottom: 16px; box-shadow: 0 2px 8px #173b2b06 }
.formgrid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; align-items: end }
.full { grid-column: 1/-1 }
@media (max-width: 850px) {
  .shell { grid-template-columns: 1fr }
}
```

### D. Screenshot of Your Page UI

*[Paste a screenshot of the seller portal → Products page showing the Inventory table and the Add product form.]*

---

## 3. JavaScript (2 Marks)

### A. File Location in Your Project

`web/app.js` (Lines 19–26 the `api()` fetch helper; Lines 481–510 the Products page with its search, Mark unavailable and Delete buttons; Lines 770–786 the product form `edit()` and its submit handler; Lines 789–800 CSV import)

### B. What This JavaScript Code Does in the Project

1. **Form validation and delete confirmation:** inputs use `required`, and the browser blocks an empty SKU, name, variant, price or stock. The script converts the price from BDT to poisha (`price_minor`), turns stock into a number, and upper-cases the SKU. Before a CSV import it rejects files over 250 KB. Deleting a product first asks `confirm("Delete …? This cannot be undone.")`.
2. **Event handling and `fetch()` calls:** it handles the form's `onsubmit`, the "+ Add product", "Edit", "Mark unavailable / Mark available", "Delete" and "Import CSV" clicks, and the search box's `oninput`. Each action sends an asynchronous JSON request (`GET`, `POST` or `DELETE`) to the Node.js backend through the shared `api()` helper.
3. **Dynamic DOM rendering:** after a change it reloads the product list, redraws the Inventory table (including the Available/Unavailable status) and shows a toast message such as "Product saved" or "Product deleted", all without reloading the page. Server errors appear in the toast or under the form.

### C. JavaScript Code

```javascript
async function api(path, body, method) {
  const response = await fetch(path, method === 'DELETE' ? { method } : body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(json.error || 'Request failed'), { status: response.status, data: json });
  return json;
}

$('#product').onsubmit = async ev => {
  ev.preventDefault();
  const f = Object.fromEntries(new FormData(ev.target));
  try {
    await api('/api/products', { sku: f.sku.toUpperCase(), name: f.name, variant: f.variant,
      price_minor: Math.round(Number(f.price) * 100), stock: Number(f.stock),
      keywords: f.keywords.split(',').map(x => x.trim()).filter(Boolean) });
    const isNew = !p.sku;
    await load(); toast(isNew ? 'Product saved. You can now add a picture.' : 'Product saved');
    if (isNew) edit(products.find(x => x.sku === f.sku.toUpperCase()) || {});
  } catch (err) { toast(err.message); }
};

$$('[data-delete]').forEach(b => { b.onclick = async () => {
  if (!confirm(`Delete ${b.dataset.delete}? The bot will stop offering it. This cannot be undone.`)) return;
  try { await api(`/api/products/${encodeURIComponent(b.dataset.delete)}`, undefined, 'DELETE'); $('#editor').innerHTML = ''; await load(); toast('Product deleted'); }
  catch (err) { toast(err.message); }
}; });
```

---

## 4. CRUD Operations (2 Marks)

### A. Controller / Backend File Location

- `src/server.mjs` (Lines 383–396): request handlers for the product routes
- `src/store.mjs` (Lines 371–409): database functions that run the SQL

### B. Database Table Name

Table **`products`** in PostgreSQL (Supabase), defined in `src/store.mjs` Lines 23–28 and 109–110, with columns `tenant_id`, `sku`, `name`, `variant`, `price_minor`, `stock`, `keywords`, `available` (the seller's Available/Unavailable status) and `deleted`. The primary key is (`tenant_id`, `sku`), so each seller has their own catalogue. Product pictures are stored in the linked table **`product_images`** (`tenant_id`, `sku`, `mime`, `data`, `updated_at`).

### C. Backend Code for Each Operation

**1. CREATE (insert data):** `POST /api/products` with a new SKU inserts a row.

```javascript
// src/server.mjs
if (req.method === 'POST') return send(res, 201, { product: await store.upsertProduct(owner.id,
  await json(req, ['sku', 'name', 'variant', 'price_minor', 'stock', 'keywords'])) });

// src/store.mjs
async upsertProduct(tenantId, input) {
  const p = validProduct(input);
  await db.run(`INSERT INTO products(tenant_id,sku,name,variant,price_minor,stock,keywords) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(tenant_id,sku) DO UPDATE SET name=excluded.name,variant=excluded.variant,
    price_minor=excluded.price_minor,stock=excluded.stock,keywords=excluded.keywords,
    available=CASE WHEN products.deleted THEN TRUE ELSE products.available END, deleted=FALSE`,
  [tenantId, p.sku, p.name, p.variant, p.price_minor, p.stock, JSON.stringify(p.keywords)]);
  await api.audit(tenantId, 'product_saved', p.sku);
  return p;
}
```

**2. READ (fetch data):** `GET /api/products` returns the seller's products (deleted ones are left out).

```javascript
// src/server.mjs
if (req.method === 'GET') return send(res, 200, { products: await store.listProducts(owner.id) });

// src/store.mjs
async listProducts(tenantId) {
  return (await db.all(`SELECT ${PRODUCT_COLUMNS} FROM products p WHERE p.tenant_id=? AND NOT p.deleted
    ORDER BY p.sku LIMIT 200`, [tenantId])).map(product);
}
```

**3. UPDATE (edit data):** the same `POST /api/products` with an existing SKU runs the `ON CONFLICT ... DO UPDATE` branch above and changes name, variant, price, stock and keywords (saving a deleted SKU again brings it back). `POST /api/products/:sku/availability` changes the product's status; an unavailable product cannot be ordered even with stock left.

```javascript
// src/server.mjs
if (availability && req.method === 'POST') {
  const body = await json(req, ['available']);
  return send(res, 200, { product: await store.setProductAvailability(owner.id, sku, body.available) });
}

// src/store.mjs
async setProductAvailability(tenantId, sku, available) {
  if (typeof available !== 'boolean') throw new AppError(400, 'available must be true or false');
  const changed = await db.run('UPDATE products SET available=? WHERE tenant_id=? AND sku=? AND NOT deleted', [available, tenantId, sku]);
  if (!changed) throw new AppError(404, 'Product not found');
  await api.audit(tenantId, available ? 'product_available' : 'product_unavailable', sku);
  return api.getProduct(tenantId, sku);
}
```

**4. DELETE (remove data):** `DELETE /api/products/:sku` removes the product and its picture. A product that already has orders is hidden instead, so those orders keep their product details.

```javascript
// src/server.mjs
if (!availability && req.method === 'DELETE') return send(res, 200, await store.deleteProduct(owner.id, sku));

// src/store.mjs
async deleteProduct(tenantId, sku) {
  return db.transaction(async () => {
    if (!await api.getProduct(tenantId, sku)) throw new AppError(404, 'Product not found');
    await db.run('DELETE FROM product_images WHERE tenant_id=? AND sku=?', [tenantId, sku]);
    const used = await db.one('SELECT 1 AS used FROM orders WHERE tenant_id=? AND sku=? LIMIT 1', [tenantId, sku]);
    if (used) await db.run('UPDATE products SET deleted=TRUE, available=FALSE WHERE tenant_id=? AND sku=?', [tenantId, sku]);
    else await db.run('DELETE FROM products WHERE tenant_id=? AND sku=?', [tenantId, sku]);
    await api.audit(tenantId, 'product_deleted', sku);
    return { deleted: sku };
  });
}
```

### D. Screenshot of Your Database Table

*[Paste a screenshot of the `products` table in the Supabase Table Editor, or the JSON from `GET /api/products`.]*

---

## 5. API / Routing (2 Marks)

### A. Route File Location

- `src/server.mjs` (Lines 383–396 for products): core API routes, matched on `url.pathname` and `req.method` with Node's built-in `http` server (no framework)
- `web/portal.mjs` (Lines 479–490): the portal checks the signed-in seller's session and forwards allowed `/api/...` paths to the core API

### B. Route & Method Table

| Operation | HTTP Method | URL / Route Path | Controller / Function Name |
| --- | --- | --- | --- |
| Create | `POST` | `/api/products` | `store.upsertProduct()` |
| Read | `GET` | `/api/products` | `store.listProducts()` |
| Update | `POST` (existing SKU) / `POST` | `/api/products` / `/api/products/:sku/availability` | `store.upsertProduct()` / `store.setProductAvailability()` |
| Delete | `DELETE` | `/api/products/:sku` | `store.deleteProduct()` |

Other routes in the project:

| Feature | Routes |
| --- | --- |
| Bot replies and keyword replies | `GET`/`POST /api/bot/replies`, `GET`/`POST /api/bot/rules`, `DELETE /api/bot/rules/:id` |
| Offers | `GET`/`POST /portal/offers`, `POST`/`DELETE /portal/offers/:id` |
| AI settings and bot on/off | `GET`/`POST /portal/ai` |
| Orders | `GET /api/orders`, `POST /api/orders/:id/confirm`, `POST /api/orders/:id/reject` |
| Take over or resume one chat | `POST /api/conversations/:id/takeover`, `POST /api/conversations/:id/resume` |
| Website contact form | `POST /public/inquiry`; the admin answers with `POST /admin/inquiries/:id/reply` |

### C. Sample Data Sent and Received

Request body sent by the Add product form (`POST /api/products`):

```json
{
  "sku": "TSHIRT-WHT-M",
  "name": "Cotton T-shirt",
  "variant": "White / M",
  "price_minor": 65000,
  "stock": 10,
  "keywords": ["tshirt", "t-shirt", "shirt", "white", "shada", "সাদা"]
}
```

Response from the server (`201 Created`):

```json
{
  "product": {
    "sku": "TSHIRT-WHT-M",
    "name": "Cotton T-shirt",
    "variant": "White / M",
    "price_minor": 65000,
    "stock": 10,
    "keywords": ["tshirt", "t-shirt", "shirt", "white", "shada", "সাদা"]
  }
}
```

### D. Screenshot of Browser Inspect → Network Tab

*[Open DevTools → Network, filter by `/api/products`, save a product, and paste a screenshot showing the `POST` request with status 201 and its Response tab.]*
