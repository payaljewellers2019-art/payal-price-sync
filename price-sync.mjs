// Payal Jewellers – bulk metal-rate price sync (Shopify Bulk Operations).
// Usage:
//   node price-sync.mjs --dry-run   compute prices, compare with live prices, change nothing
//   node price-sync.mjs             update all prices in one bulk operation
//   node price-sync.mjs --force     skip the >10% rate-change guard
// Config: .env next to this file (see .env.example). Never commit .env.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const DIR = dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry-run');
const FORCE = args.has('--force');
const QUICK = args.has('--quick');

// ---------- config ----------
const env = {};
const envFile = join(DIR, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const cfg = (k, d) => process.env[k] ?? env[k] ?? d;
const SHOP = cfg('SHOP', 'payaljewellers-store');
const API = cfg('API_VERSION', '2026-10');
const MAX_RATE_CHANGE = Number(cfg('MAX_RATE_CHANGE_PCT', '10'));
const DEFAULT_MK_GOLD = 12, DEFAULT_MK_SILVER = 20, GST = 1.03;
const MAX_GRAMS = 2000; // heavier than 2 kg = weight typo, skip the variant
const HALLMARK = 90; // BIS hallmark charge in ₹, added to every 22K / 18K gold variant (after GST). Theme pj-product.liquid uses the same 90.

const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
const log = (...a) => console.log(`[${secs()}]`, ...a);

// ---------- auth ----------
async function getToken() {
  if (cfg('SHOPIFY_TOKEN')) return cfg('SHOPIFY_TOKEN');
  const id = cfg('CLIENT_ID'), secret = cfg('CLIENT_SECRET');
  if (!id || !secret) throw new Error('Set SHOPIFY_TOKEN, or CLIENT_ID + CLIENT_SECRET, in .env');
  const r = await fetch(`https://${SHOP}.myshopify.com/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret }),
  });
  if (!r.ok) throw new Error(`Token request failed: HTTP ${r.status} ${await r.text()}`);
  return (await r.json()).access_token;
}

let TOKEN;
async function gql(query, variables = {}) {
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(`https://${SHOP}.myshopify.com/admin/api/${API}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': TOKEN },
      body: JSON.stringify({ query, variables }),
    });
    if ((r.status === 429 || r.status >= 500) && attempt < 5) { await sleep(1000 * attempt); continue; }
    const j = await r.json();
    if (!r.ok || j.errors) throw new Error(`GraphQL error: ${JSON.stringify(j.errors || j)}`);
    return j.data;
  }
}
const sleep = ms => new Promise(res => setTimeout(res, ms));

// ---------- metal rates ----------
async function getRates() {
  const d = await gql(`{ metaobjects(type: "metal_rate", first: 2, sortKey: "updated_at", reverse: true) {
      nodes { id updatedAt fields { key value } } } }`);
  const parse = n => {
    const f = Object.fromEntries(n.fields.map(x => [x.key, Number(x.value)]));
    const pick = re => { const k = Object.keys(f).find(k => re.test(k)); return k ? f[k] : 0; };
    // rates are entered per 10 g
    return { id: n.id, at: n.updatedAt,
      g22: pick(/22/) / 10, g18: pick(/18/) / 10, s925: pick(/925|92_?5/) / 10,
      silver: pick(/^silver(?!.*(925|92_?5))/) / 10 };
  };
  const [cur, prev] = d.metaobjects.nodes.map(parse);
  if (!cur) throw new Error('No metal_rate entry found');
  return { cur, prev };
}

// Typo guard: a rate (per 10 g) outside these ranges is a typo (missing / extra zero).
// It does NOT compare with the previous entry, so a real big market move is never blocked.
const RANGE = { g22: [30000, 600000], g18: [20000, 500000], silver: [300, 30000], s925: [300, 30000] };
function rateGuard(cur) {
  if (FORCE) return;
  for (const [k, [lo, hi]] of Object.entries(RANGE)) {
    const v = cur[k] * 10;
    if (v && (v < lo || v > hi))
      throw new Error(`RATE GUARD: ${k} = ${v} per 10 g is outside ${lo}-${hi}. Looks like a typo. Nothing was updated. Fix the rate (or re-run with --force).`);
  }
  if (cur.g18 && cur.g22 && cur.g18 > cur.g22)
    throw new Error(`RATE GUARD: 18K (${cur.g18 * 10}) is higher than 22K (${cur.g22 * 10}). Looks like the two rates are swapped. Nothing was updated.`);
}

// ---------- bulk helpers ----------
async function runBulkQuery(query) {
  const d = await gql(`mutation($q: String!) { bulkOperationRunQuery(query: $q) {
      bulkOperation { id status } userErrors { field message } } }`, { q: query });
  const ue = d.bulkOperationRunQuery.userErrors;
  if (ue.length) throw new Error('bulkOperationRunQuery: ' + JSON.stringify(ue));
  return waitBulk(d.bulkOperationRunQuery.bulkOperation.id);
}

async function waitBulk(id) {
  for (;;) {
    const d = await gql(`query($id: ID!) { node(id: $id) { ... on BulkOperation {
        status errorCode objectCount url partialDataUrl } } }`, { id });
    const op = d.node;
    if (op.status === 'COMPLETED') return op;
    if (['FAILED', 'CANCELED', 'EXPIRED'].includes(op.status))
      throw new Error(`Bulk operation ${op.status} ${op.errorCode || ''}`);
    await sleep(1000);
  }
}

async function readJsonl(url) {
  if (!url) return [];
  const txt = await (await fetch(url)).text();
  return txt.split('\n').filter(Boolean).map(l => JSON.parse(l));
}

// ---------- fetch products ----------
async function fetchProducts() {
  const op = await runBulkQuery(`{ products(query: "status:active OR status:draft") { edges { node {
      id title
      metafields(namespace: "custom") { edges { node { key value } } }
      variants { edges { node { id title price compareAtPrice
        metafield(namespace: "custom", key: "net_weight") { value }
        inventoryItem { measurement { weight { unit value } } } } } } } } } }`);
  const rows = await readJsonl(op.url);
  const byId = new Map();
  for (const r of rows) {
    if (!r.__parentId) byId.set(r.id, { ...r, mf: {}, variants: [] });
    else if (r.id?.includes('/ProductVariant/')) byId.get(r.__parentId)?.variants.push(r);
    else if ('key' in r) { const p = byId.get(r.__parentId); if (p) p.mf[r.key] = r.value; }
  }
  return [...byId.values()];
}

// ---------- price formula (same as theme) ----------
// price = round((metal + making x (1 - discount) + stone + moti + rhodium) x 1.03) + hallmark (gold only)
// metal = NET weight (variant field 'Net weight', else shipping weight) x rate
const GRAMS = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.3495, POUNDS: 453.592 };
function priceFor(p, v, R) {
  if (p.mf['1_gram_gold'] === 'true') return { skip: '1 Gram Gold (fixed price)' };
  const gross = (v.inventoryItem?.measurement?.weight?.value || 0) * (GRAMS[v.inventoryItem?.measurement?.weight?.unit] || 1);
  const net = Number(v.metafield?.value || 0);
  const w = net > 0 ? net : gross;
  let rate = 0, dm = DEFAULT_MK_SILVER, hm = 0;
  // purity from the variant name, any case / spacing: 22K, 22k, 22 KT, 18k, Sterling, 92.5
  const t = v.title;
  if (/\b18\s*k/i.test(t)) { rate = R.g18; dm = DEFAULT_MK_GOLD; hm = HALLMARK; }
  else if (/\b22\s*k/i.test(t)) { rate = R.g22; dm = DEFAULT_MK_GOLD; hm = HALLMARK; }
  else if (/sterling|92\.?5/i.test(t)) rate = R.s925;
  else if (p.mf.silver === 'true') rate = R.silver;
  if (!(rate > 0) || !(w > 0)) return { skip: `no ${!(w > 0) ? 'weight' : 'rate/purity'}` };
  // Safety: a jewellery piece over 2 kg is a typo (e.g. 8215 kg instead of 8.215 g). Do not price it.
  if (w > MAX_GRAMS) return { skip: `weight looks wrong (${w} g) – fix the variant weight` };
  const mkPct = (p.mf.making_charge !== undefined && p.mf.making_charge !== '' ? Number(p.mf.making_charge) : dm) / 100;
  const dsc = Number(p.mf.discount_on_making || 0) / 100;
  const metal = w * rate, making = metal * mkPct;
  const extra = ['stone_charge', 'moti_charge', 'rhodium_charge', 'dial_charge'].reduce((a, k) => a + Math.max(0, Number(p.mf[k] || 0)), 0);
  const full = Math.round((metal + making + extra) * GST) + hm;
  const price = Math.round((metal + making * (1 - dsc) + extra) * GST) + hm;
  if (!(price > 0)) return { skip: 'computed price <= 0' };
  return { price, compareAt: dsc > 0 ? full : null };
}

// ---------- bulk mutation ----------
async function runBulkUpdate(lines) {
  const jsonl = lines.map(l => JSON.stringify(l)).join('\n');
  const s = await gql(`mutation { stagedUploadsCreate(input: [{ resource: BULK_MUTATION_VARIABLES,
      filename: "prices.jsonl", mimeType: "text/jsonl", httpMethod: POST }]) {
      stagedTargets { url resourceUrl parameters { name value } } userErrors { message } } }`);
  const tgt = s.stagedUploadsCreate.stagedTargets[0];
  const form = new FormData();
  for (const p of tgt.parameters) form.append(p.name, p.value);
  form.append('file', new Blob([jsonl], { type: 'text/jsonl' }), 'prices.jsonl');
  const up = await fetch(tgt.url, { method: 'POST', body: form });
  if (!up.ok) throw new Error(`Staged upload failed: HTTP ${up.status}`);
  const key = tgt.parameters.find(p => p.name === 'key').value;
  const m = await gql(`mutation($path: String!) { bulkOperationRunMutation(
      mutation: "mutation call($productId: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $productId, variants: $variants) { userErrors { field message } } }",
      stagedUploadPath: $path) { bulkOperation { id status } userErrors { field message } } }`, { path: key });
  const ue = m.bulkOperationRunMutation.userErrors;
  if (ue.length) throw new Error('bulkOperationRunMutation: ' + JSON.stringify(ue));
  const op = await waitBulk(m.bulkOperationRunMutation.bulkOperation.id);
  const res = await readJsonl(op.url);
  const errs = res.filter(r => r.data?.productVariantsBulkUpdate?.userErrors?.length || r.errors);
  return { count: res.length, errs };
}

// ---------- main ----------
async function main() {
  TOKEN = await getToken();
  const { cur, prev } = await getRates();
  log(`Rate entry ${cur.at}: 22K ${cur.g22 * 10}, 18K ${cur.g18 * 10}, Silver ${cur.silver * 10}, 92.5 ${cur.s925 * 10} (per 10 g)`);

  // --quick: only a cheap rate check. Do the full product check only if the rate entry
  // was saved in the last 20 minutes (the workflow runs a full check every 30 minutes anyway).
  if (QUICK) {
    const ageMin = (Date.now() - Date.parse(cur.at)) / 60000;
    if (ageMin > 20) {
      // Also react fast to product edits (weight / making / new variant) saved in the last 6 minutes.
      const since = new Date(Date.now() - 6 * 60000).toISOString().replace(/\.\d+Z$/, 'Z');
      const d = await gql(`{ products(first: 1, query: "updated_at:>'${since}'") { nodes { title } } }`);
      const edited = d.products?.nodes?.[0];
      if (!edited) { log(`Quick check: rate unchanged for ${Math.round(ageMin)} min, no product edits. Nothing to do.`); return; }
      log(`Quick check: product edited recently ("${edited.title}"). Checking all products...`);
    } else log(`Quick check: new rate saved ${Math.round(ageMin)} min ago. Checking all products...`);
  }

  const products = await fetchProducts();
  log(`Fetched ${products.length} products, ${products.reduce((n, p) => n + p.variants.length, 0)} variants`);

  const lines = [], skipped = [], diffs = [], changedIds = new Set();
  let same = 0;
  for (const p of products) {
    const vs = [];
    for (const v of p.variants) {
      const r = priceFor(p, v, cur);
      if (r.skip) { if (!r.skip.startsWith('1 Gram')) skipped.push(`${p.title} / ${v.title}: ${r.skip}`); continue; }
      const live = Math.round(Number(v.price));
      const liveCmp = v.compareAtPrice ? Math.round(Number(v.compareAtPrice)) : null;
      if (live === r.price && liveCmp === r.compareAt) same++;
      else { changedIds.add(p.id); diffs.push(`${p.title} / ${v.title}: live ${live} (MRP ${liveCmp}) -> new ${r.price} (MRP ${r.compareAt})`); }
      vs.push({ id: v.id, price: String(r.price), compareAtPrice: r.compareAt === null ? null : String(r.compareAt) });
    }
    if (vs.length) lines.push({ productId: p.id, variants: vs });
  }
  log(`To update: ${lines.length} products. Same as live: ${same}. Different: ${diffs.length}. Skipped: ${skipped.length}`);
  writeFileSync(join(DIR, 'last-run.txt'),
    `Run ${new Date().toISOString()} ${DRY ? '(dry run)' : ''}\n\nDIFFERENT FROM LIVE:\n${diffs.join('\n')}\n\nSKIPPED (price NOT set):\n${skipped.join('\n')}\n`);

  if (DRY) { log('Dry run: nothing changed. Details in last-run.txt'); return; }
  if (!diffs.length) { log('All prices already match today\'s rate. Nothing to update.'); return; }
  try { rateGuard(cur); } catch (e) { console.error(e.message); process.exitCode = 3; return; }
  // send only products that have at least one changed variant
  const todo = lines.filter(l => changedIds.has(l.productId));
  log(`Updating ${todo.length} products...`);
  const r = await runBulkUpdate(todo);
  log(`Bulk update done: ${r.count} products processed, ${r.errs.length} with errors`);
  if (r.errs.length) { console.error(JSON.stringify(r.errs.slice(0, 5), null, 1)); process.exitCode = 2; }
  log(`TOTAL TIME ${secs()}`);
}

main().catch(e => { console.error(`[${secs()}] FAILED:`, e.message); process.exitCode = 1; });
