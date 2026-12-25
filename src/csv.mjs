/**
 * Product CSV import. Columns (header row required, any order, case does not matter):
 *   sku,name,variant,price,stock,keywords,status
 * Common other names are accepted too (Product or Title for name, Qty for stock, Price (BDT) ...),
 * so a sheet copied from the Inventory table imports as it is. Other columns (Image ...) are ignored.
 * price is in BDT (e.g. 650, 650.50 or ৳1,850); keywords are separated by ';'; status is
 * Available or Unavailable (optional). Each row is checked with the same validProduct() used by the product API.
 */
import { AppError, validProduct } from './security.mjs';

export const MAX_CSV_ROWS = 200;
const COLUMNS = ['sku', 'name', 'variant', 'price', 'stock', 'keywords', 'status'];
const OPTIONAL = new Set(['keywords', 'status']);
// Other header names people use for each column (compared after normalizeHeader).
const ALIASES = {
  sku: ['sku', 'code', 'product code', 'item code', 'sku code'],
  name: ['name', 'product', 'product name', 'title', 'item', 'item name', 'নাম', 'পণ্য', 'পণ্যের নাম'],
  variant: ['variant', 'variation', 'option', 'ভ্যারিয়েন্ট'],
  price: ['price', 'unit price', 'price bdt', 'price tk', 'dam', 'দাম', 'মূল্য'],
  stock: ['stock', 'qty', 'quantity', 'stock qty', 'স্টক', 'পরিমাণ'],
  keywords: ['keywords', 'keyword', 'tags', 'search keywords'],
  status: ['status', 'availability', 'available'],
};
const LABELS = { sku: 'sku', name: 'name (or Product)', variant: 'variant', price: 'price', stock: 'stock (or Qty)' };
/** "Price (BDT)" -> "price", "Product_Name" -> "product name". */
const normalizeHeader = cell => cell.replace(/\(.*?\)/g, ' ').trim().toLowerCase().replace(/[_\s]+/g, ' ').trim();
const AVAILABLE = new Set(['available', 'active', 'in stock', 'yes', 'on', 'true', 'চালু', 'আছে']);
const UNAVAILABLE = new Set(['unavailable', 'not available', 'inactive', 'hidden', 'no', 'off', 'false', 'বন্ধ', 'নেই']);

/** RFC 4180-style parser: quoted fields, "" escapes, commas/newlines inside quotes, CRLF. */
export function parseCsvRows(text) {
  const rows = [];
  let row = [], field = '', quoted = false, i = 0;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  while (i < source.length) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += char; i++; continue;
    }
    if (char === '"' && field === '') { quoted = true; i++; continue; }
    if (char === ',') { row.push(field); field = ''; i++; continue; }
    if (char === '\r' || char === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
      i += char === '\r' && source[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += char; i++;
  }
  if (quoted) throw new AppError(400, 'CSV has an unclosed quote');
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(cells => cells.some(cell => cell.trim() !== ''));
}

function priceToMinor(value) {
  const text = String(value).trim().replace(/^(?:৳|tk\.?|bdt)\s*/i, '').replace(/,/g, '');
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(text)) return NaN;
  const [whole, fraction = ''] = text.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

/**
 * Returns { products, errors, availability }. errors is [{ row, message }] using 1-based CSV line numbers;
 * availability maps SKU -> true/false for rows whose status column says Available or Unavailable.
 */
export function parseProductCsv(text) {
  if (typeof text !== 'string' || !text.trim()) throw new AppError(400, 'CSV file is empty');
  const rows = parseCsvRows(text);
  const rawHeader = rows.shift() ?? [];
  const header = rawHeader.map(normalizeHeader);
  const index = Object.fromEntries(COLUMNS.map(column => [column, header.findIndex(cell => ALIASES[column].includes(cell))]));
  const missing = COLUMNS.filter(column => !OPTIONAL.has(column) && index[column] < 0);
  if (missing.length) {
    const found = rawHeader.map(cell => cell.trim()).filter(Boolean).join(', ') || 'none';
    throw new AppError(400, `CSV header is missing: ${missing.map(column => LABELS[column]).join(', ')}. The first row of your file has: ${found}`);
  }
  if (rows.length > MAX_CSV_ROWS) throw new AppError(400, `CSV has more than ${MAX_CSV_ROWS} products`);
  const products = [], errors = [], seen = new Set(), availability = {};
  rows.forEach((cells, position) => {
    const row = position + 2;
    const cell = column => (index[column] >= 0 ? (cells[index[column]] ?? '') : '').trim();
    try {
      const stockText = cell('stock');
      const input = {
        sku: cell('sku').toUpperCase(), name: cell('name'), variant: cell('variant'),
        price_minor: priceToMinor(cell('price')),
        stock: /^\d{1,7}$/.test(stockText) ? Number(stockText) : NaN,
        keywords: cell('keywords').split(';').map(word => word.trim()).filter(Boolean).slice(0, 20),
      };
      const product = validProduct(input);
      if (seen.has(product.sku)) throw new AppError(400, `Duplicate SKU ${product.sku}`);
      const status = cell('status').toLowerCase();
      if (status && !AVAILABLE.has(status) && !UNAVAILABLE.has(status)) throw new AppError(400, 'Status must be Available or Unavailable');
      seen.add(product.sku);
      products.push(product);
      if (status) availability[product.sku] = AVAILABLE.has(status);
    } catch (error) {
      errors.push({ row, message: error instanceof AppError ? error.message : 'Invalid row' });
    }
  });
  if (!products.length && !errors.length) throw new AppError(400, 'CSV has no product rows');
  return { products, errors, availability };
}
