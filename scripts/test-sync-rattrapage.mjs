// Un arrivage écrit lentement dans le cloud peut avoir des numéros plus petits que des ventes écrites pendant ce temps :
// un appareil « sautait » alors ces articles (affichés « Sans page »). Le rattrapage compare les listes et les récupère.
import { chromium } from '/opt/npm-tools/node_modules/playwright/index.mjs';
const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const ctx = await b.newContext({ viewport: { width: 1200, height: 900 } });
let fail = 0; const ok = (c, m) => { console.log((c ? 'OK   ' : 'FAIL ') + m); if (!c) fail++; };
const now = new Date().toISOString();
const prod = { id: 'p_saute', name: 'ARTICLE SAUTÉ', code: 'X1', categoryId: 'cat_x', active: true, createdAt: now, updatedAt: now, _v: Date.now(), _f: {} };
const vari = { id: 'v_p_saute', productId: 'p_saute', sku: 'X1', createdAt: now, updatedAt: now, _v: Date.now(), _f: {} };
const rows = { products: [prod], variants: [vari] };
let listCalls = 0;
await ctx.route('https://mock.supabase.co/**', async (route) => {
  const req = route.request(); const url = new URL(req.url()); const q = url.search;
  if (url.pathname.startsWith('/auth/')) return route.fulfill({ json: { access_token: 'a', refresh_token: 'r', expires_in: 3600 } });
  if (req.method() !== 'GET') return route.fulfill({ json: [] });
  const tbl = (url.searchParams.get('tbl') || '').replace('eq.', '');
  if (url.searchParams.get('select') === 'id,v:data->_v') { listCalls++; return route.fulfill({ json: (rows[tbl] || []).map((r) => ({ id: r.id, v: r._v })) }); }
  if (url.searchParams.get('select') === 'tbl,id,data,rev' && url.searchParams.get('id')) {
    return route.fulfill({ json: (rows[tbl] || []).filter((r) => q.includes(encodeURIComponent(`"${r.id}"`)) || decodeURIComponent(q).includes(`"${r.id}"`)).map((r, i) => ({ tbl, id: r.id, data: r, rev: 10 + i })) });
  }
  return route.fulfill({ json: [] }); // le suivi par numéros ne renvoie rien : les fiches ont été « sautées »
});
const p = await ctx.newPage(); p.on('pageerror', (e) => { console.log('ERR', e.message); fail++; });
await p.goto('http://localhost:5173/'); await p.waitForTimeout(600);
await p.getByLabel("Nom d'utilisateur").fill('super-adm'); await p.locator('input[type=password]').fill('anosy'); await p.keyboard.press('Enter');
await p.getByRole('button', { name: 'Plus tard' }).click(); await p.waitForTimeout(400);
await p.evaluate(async () => { await window.__tsena.setMeta('catchUpAt', 0); await window.__tsena.setMeta('cloud', { url: 'https://mock.supabase.co', anonKey: 'k', email: 'e@x', accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }); });
await p.evaluate(() => window.__tsena.syncNow(true)); await p.waitForTimeout(500);
ok(!!(await p.evaluate(() => window.__tsena.getRaw('products', 'p_saute'))), 'l’article sauté est récupéré');
ok(!!(await p.evaluate(() => window.__tsena.getRaw('variants', 'v_p_saute'))), 'sa variante aussi');
const st = await p.evaluate(() => window.__tsena.syncStatus()); ok(st.state === 'ok', `synchro OK (${st.state} ${st.error ?? ''})`);
const before = listCalls; await p.evaluate(() => window.__tsena.syncNow(true)); await p.waitForTimeout(300);
ok(listCalls === before, 'pas de nouveau rattrapage avant 20 min (économie de données)');
console.log(fail ? `${fail} échec(s)` : 'Tout est bon'); await b.close(); process.exit(fail ? 1 : 0);
