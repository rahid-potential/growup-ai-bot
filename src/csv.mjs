/**
 * Product CSV import. Columns (header row required, any order):
 *   sku,name,variant,price,stock,keywords
 * price is in BDT (e.g. 650 or 650.50); keywords are separated by ';'.
 * Each row is checked with the same validProduct() used by the product API.
 */
import { AppError, validProduct } from './security.mjs';

export const MAX_CSV_ROWS = 200;
const COLUMNS = ['sku', 'name', 'variant', 'price', 'stock', 'keywords'];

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

/** Returns { products, errors }. errors is [{ row, message }] using 1-based CSV line numbers. */
export function parseProductCsv(text) {
  if (typeof text !== 'string' || !text.trim()) throw new AppError(400, 'CSV file is empty');
  const rows = parseCsvRows(text);
  const header = rows.shift()?.map(cell => cell.trim().toLowerCase()) ?? [];
  const missing = COLUMNS.filter(column => column !== 'keywords' && !header.includes(column));
  if (missing.length) throw new AppError(400, `CSV header is missing: ${missing.join(', ')}`);
  if (rows.length > MAX_CSV_ROWS) throw new AppError(400, `CSV has more than ${MAX_CSV_ROWS} products`);
  const index = Object.fromEntries(COLUMNS.map(column => [column, header.indexOf(column)]));
  const products = [], errors = [], seen = new Set();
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
      seen.add(product.sku);
      products.push(product);
    } catch (error) {
      errors.push({ row, message: error instanceof AppError ? error.message : 'Invalid row' });
    }
  });
  if (!products.length && !errors.length) throw new AppError(400, 'CSV has no product rows');
  return { products, errors };
}
