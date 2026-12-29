// Speed-test helper: create or delete dummy DRAFT products tagged "pj-test".
//   node test-products.mjs --create 3500
//   node test-products.mjs --delete        (deletes ONLY products tagged pj-test)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const DIR = dirname(fileURLToPath(import.meta.url));
const env = Object.fromEntries(readFileSync(join(DIR, '.env'), 'utf8').split(/\r?\n/)
  .map(l => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)).filter(Boolean).map(m => [m[1], m[2]]));
const SHOP = env.SHOP, API = env.API_VERSION || '2026-10', TAG = 'pj-test';
const t0 = Date.now(), log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let TOKEN;

async function token() {
  const r = await fetch(`https://${SHOP}.myshopify.com/admin/oauth/access_token`, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET }) });
  if (!r.ok) throw new Error('token ' + r.status);
  return (await r.json()).access_token;
}
async function gql(query, variables = {}) {
  const r = await fetch(`https://${SHOP}.myshopify.com/admin/api/${API}/graphql.json`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': TOKEN }, body: JSON.stringify({ query, variables }) });
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors));
  return j.data;
}
async function waitBulk(id) {
  for (;;) {
    const op = (await gql(`query($id: ID!) { node(id: $id) { ... on BulkOperation { status errorCode objectCount url } } }`, { id })).node;
    if (op.status === 'COMPLETED') return op;
    if (['FAILED', 'CANCELED', 'EXPIRED'].includes(op.status)) throw new Error('bulk ' + op.status + ' ' + op.errorCode);
    await sleep(1000);
  }
}
async function bulkMutation(mutation, lines) {
  const s = await gql(`mutation { stagedUploadsCreate(input: [{ resource: BULK_MUTATION_VARIABLES, filename: "v.jsonl",
      mimeType: "text/jsonl", httpMethod: POST }]) { stagedTargets { url parameters { name value } } } }`);
  const t = s.stagedUploadsCreate.stagedTargets[0], form = new FormData();
  for (const p of t.parameters) form.append(p.name, p.value);
  form.append('file', new Blob([lines.map(l => JSON.stringify(l)).join('\n')]), 'v.jsonl');
  if (!(await fetch(t.url, { method: 'POST', body: form })).ok) throw new Error('upload failed');
  const m = await gql(`mutation($m: String!, $p: String!) { bulkOperationRunMutation(mutation: $m, stagedUploadPath: $p) {
      bulkOperation { id } userErrors { message } } }`, { m: mutation, p: t.parameters.find(p => p.name === 'key').value });
  if (m.bulkOperationRunMutation.userErrors.length) throw new Error(JSON.stringify(m.bulkOperationRunMutation.userErrors));
  const op = await waitBulk(m.bulkOperationRunMutation.bulkOperation.id);
  const res = (await (await fetch(op.url)).text()).split('\n').filter(Boolean).map(l => JSON.parse(l));
  const errs = res.filter(r => r.errors || Object.values(r.data || {}).some(x => x?.userErrors?.length));
  return { count: res.length, errs };
}

async function create(n) {
  const lines = [];
  for (let i = 1; i <= n; i++) {
    const w = 2 + (i % 40) * 0.5; // 2 g .. 21.5 g
    lines.push({ input: {
      title: `TEST-${String(i).padStart(4, '0')}`, status: 'DRAFT', tags: [TAG], vendor: 'Payal Jewellers',
      productOptions: [{ name: 'Purity', values: [{ name: '22K' }, { name: '18K' }] }],
      metafields: [{ namespace: 'custom', key: 'making_charge', type: 'number_decimal', value: '12' }],
      variants: ['22K', '18K'].map(k => ({ optionValues: [{ optionName: 'Purity', name: k }], price: '1',
        inventoryItem: { tracked: false, measurement: { weight: { value: w, unit: 'GRAMS' } } } })),
    } });
  }
  log(`Creating ${n} draft test products...`);
  const r = await bulkMutation(`mutation call($input: ProductSetInput!) { productSet(input: $input, synchronous: true) {
      product { id } userErrors { field message } } }`, lines);
  log(`Created: ${r.count} processed, ${r.errs.length} errors`);
  if (r.errs.length) console.error(JSON.stringify(r.errs.slice(0, 3)));
}

async function remove() {
  const q = await gql(`mutation { bulkOperationRunQuery(query: "{ products(query: \\"tag:${TAG} AND status:draft\\") { edges { node { id title tags } } } }") {
      bulkOperation { id } userErrors { message } } }`);
  const op = await waitBulk(q.bulkOperationRunQuery.bulkOperation.id);
  const rows = op.url ? (await (await fetch(op.url)).text()).split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  const ids = rows.filter(p => p.tags?.includes(TAG) && /^TEST-\d{4}$/.test(p.title)).map(p => p.id);
  log(`Found ${ids.length} test products to delete`);
  if (!ids.length) return;
  const r = await bulkMutation(`mutation call($input: ProductDeleteInput!) { productDelete(input: $input) { deletedProductId userErrors { message } } }`,
    ids.map(id => ({ input: { id } })));
  log(`Deleted: ${r.count} processed, ${r.errs.length} errors`);
}

TOKEN = await token();
const a = process.argv.slice(2);
if (a[0] === '--create') await create(Number(a[1] || 3500));
else if (a[0] === '--delete') await remove();
else console.log('Use --create N or --delete');
