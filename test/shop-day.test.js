'use strict';
/* Full shop-day test against the real server with isolated temp data + test keys. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hawrs-test-'));
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const pubPath = path.join(tmp, 'pub.pem');
fs.writeFileSync(pubPath, publicKey.export({ type: 'spki', format: 'pem' }));
process.env.HAWRS_PUBLIC_KEY_PATH = pubPath;
process.env.HAWRS_MACHINE_ID = 'AAAA-BBBB-CCCC-DDDD';
const codeFor = (mid) => crypto.sign(null, Buffer.from('HAWRS-ACTIVATE:' + mid), privateKey).toString('base64url');

const { createServer } = require('../src/server');
let base, server, dbHandle;
async function start() {
  const made = createServer(path.join(tmp, 'data'));
  server = made.server; dbHandle = made.db;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
}
async function api(method, p, body, token) {
  const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', 'x-token': token || '' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
let passed = 0;
function check(name, cond, extra) { assert(cond, name + ' ' + (extra || '')); passed++; console.log('PASS', name, extra || ''); }

(async () => {
  await start();
  // Activation
  let r = await api('GET', '/api/status');
  check('locked before activation', r.data.activated === false && r.data.machine_id === 'AAAA-BBBB-CCCC-DDDD');
  r = await api('POST', '/api/login', { pin: '1234' });
  check('login blocked while locked', r.status === 403);
  r = await api('POST', '/api/activate', { code: codeFor('1111-2222-3333-4444') });
  check('code for other machine rejected', r.status === 403);
  r = await api('POST', '/api/activate', { code: 'AAAA' });
  check('wrong code rejected', r.status === 403);
  r = await api('POST', '/api/activate', { code: codeFor('AAAA-BBBB-CCCC-DDDD') });
  check('right code unlocks', r.status === 200 && r.data.activated === true);

  // Owner + cashier
  r = await api('POST', '/api/setup', { name: 'عمرو', pin: '1234' });
  const owner = r.data.token; check('owner setup', !!owner);
  r = await api('POST', '/api/users', { name: 'كاشير', role: 'cashier', pin: '5678' }, owner);
  check('cashier created', r.status === 200);
  r = await api('POST', '/api/login', { pin: '5678' });
  const cashier = r.data.token; check('cashier login', r.data.user.role === 'cashier');
  r = await api('POST', '/api/login', { pin: '9999' });
  check('wrong PIN rejected', r.status === 401);

  // Items
  r = await api('POST', '/api/items', { name: 'هودي', purchase: 450, sale: 850, variants: [
    { size: 'M', color: 'أسود', stock: 10 }, { size: 'L', color: 'أسود', stock: 5 }, { size: 'M', color: 'رمادي', stock: 4 }] }, owner);
  const hoodieId = r.data.id;
  await api('POST', '/api/items', { name: 'تيشيرت', purchase: 180, sale: 350, variants: [
    { size: 'M', color: 'أبيض', stock: 8 }, { size: 'L', color: 'أبيض', stock: 2 }] }, owner);
  r = await api('GET', '/api/items', null, cashier);
  check('cashier cannot see purchase price', r.data.every((i) => i.purchase_c === 0));
  r = await api('POST', '/api/items', { name: 'ممنوع', purchase: 1, sale: 2, variants: [] }, cashier);
  check('cashier item create blocked', r.status === 403);
  r = await api('PUT', '/api/items/' + hoodieId, { sale: 1, variants: [{ size: 'M', color: 'أسود', stock: 999 }] }, cashier);
  check('cashier item edit price/stock blocked', r.status === 403);
  r = await api('POST', '/api/items', { name: 'صورة خبيثة', photo: 'x" onerror="alert(1)', purchase: 1, sale: 2, variants: [] }, owner);
  check('stored-XSS photo rejected', r.status === 400);
  const uiJs = await (await fetch(base + '/app.js')).text();
  check('item photo escaped in UI', (uiJs.match(/esc\(i\.photo\)/g) || []).length >= 2 && !uiJs.includes('src="${i.photo}"'));
  check('cashier UI hides stocktake/reports/suppliers-expenses screens',
    uiJs.includes("const OWNER_SCREENS = ['stocktake','reports','more']") &&
    uiJs.includes('!OWNER_SCREENS.includes(k)') &&
    uiJs.includes("OWNER_SCREENS.includes(screen)) screen='pos'"));
  check('cashier UI hides add-item form and never fetches expenses',
    uiJs.includes("${me.role==='owner'?`<div class=\"card\"><h2>إضافة صنف</h2>") &&
    uiJs.includes("const expenses = me.role==='owner' ? await api('GET','/api/expenses') : [];"));
  const items = (await api('GET', '/api/items', null, owner)).data;
  const V = (name, size, color) => items.find((i) => i.name === name).variants.find((v) => v.size === size && v.color === color);
  const hoodieM = V('هودي', 'M', 'أسود'), hoodieL = V('هودي', 'L', 'أسود'), hoodieGrey = V('هودي', 'M', 'رمادي');
  const teeM = V('تيشيرت', 'M', 'أبيض'), teeL = V('تيشيرت', 'L', 'أبيض');
  check('barcodes unique per variant', new Set(items.flatMap((i) => i.variants.map((v) => v.barcode))).size === 5);

  // No partial save: a 400 must leave DB and daily backup exactly as before.
  const dailyPath = path.join(tmp, 'data', 'backups', 'hawrs-backup-' + new Date().toISOString().slice(0, 10) + '.json');
  const backupBefore = fs.readFileSync(dailyPath, 'utf8');
  r = await api('PUT', '/api/items/' + hoodieId, { name: 'اسم مرفوض', sale: 1, variants: [
    { size: 'M', color: 'أسود', stock: 999 }, { size: 'L', color: 'أسود', stock: -1 }] }, owner);
  check('item update with bad variant rejected 400', r.status === 400);
  let hoodieNow = (await api('GET', '/api/items', null, owner)).data.find((i) => i.id === hoodieId);
  check('failed item update saved nothing (name/price/stock intact)',
    hoodieNow.name === 'هودي' && hoodieNow.sale_c === 85000 &&
    hoodieNow.variants.find((v) => v.id === hoodieM.id).stock === 10);
  check('daily backup untouched by failed update', fs.readFileSync(dailyPath, 'utf8') === backupBefore);
  r = await api('POST', '/api/items', { name: 'صنف جزئي', purchase: 1, sale: 2, variants: [
    { size: 'M', color: 'أسود', stock: 1 }, { size: 'L', color: 'أسود', stock: -2 }] }, owner);
  check('item create with bad variant rejected 400', r.status === 400);
  check('failed item create saved no item',
    !(await api('GET', '/api/items', null, owner)).data.some((i) => i.name === 'صنف جزئي'));
  r = await api('PUT', '/api/items/' + hoodieId, { sale: 851, variants: [{ size: 'M', color: 'أسود', stock: 10 }] }, owner);
  check('valid item update succeeds', r.status === 200);
  check('daily backup refreshed with new data after success',
    JSON.parse(fs.readFileSync(dailyPath, 'utf8')).tables.items.find((i) => i.id === hoodieId).sale_c === 85100);
  await api('PUT', '/api/items/' + hoodieId, { sale: 850, variants: [{ size: 'M', color: 'أسود', stock: 10 }] }, owner);

  // Sale before shift blocked, then open shift 500
  r = await api('POST', '/api/orders', { lines: [{ variant_id: hoodieM.id, qty: 1 }], pay_method: 'cash' }, cashier);
  check('sale before shift blocked', r.status === 409);
  r = await api('POST', '/api/shifts/open', { float: 500 }, cashier);
  check('shift opened float 500', r.status === 200 && r.data.float_c === 50000);
  r = await api('POST', '/api/shifts/open', { float: 0 }, cashier);
  check('second shift blocked', r.status === 409);

  // Cash sale with 10% discount: 2x850=1700-170=1530 profit 630
  r = await api('POST', '/api/orders', { lines: [{ variant_id: hoodieM.id, qty: 2 }], discount_percent: 10, pay_method: 'cash', customer_name: 'أحمد', customer_phone: '01000000001' }, cashier);
  check('cash sale total 1530', r.data.total_c === 153000, r.data.invoice);
  check('cashier response hides profit', r.data.profit_c === 0);
  const inv1 = r.data.invoice;
  check('invoice number issued', /^INV-\d+$/.test(inv1), inv1);
  r = await api('GET', '/api/orders?q=' + inv1, null, owner);
  check('orders search by invoice + profit 630', r.data.length === 1 && r.data[0].profit_c === 63000);

  // Credit: 2x350=700 paid 200 debt 500, then payment 300 -> debt 200, profit 340
  r = await api('POST', '/api/orders', { lines: [{ variant_id: teeM.id, qty: 2 }], pay_method: 'credit', paid: 200, customer_name: 'سارة', customer_phone: '01000000002' }, cashier);
  check('credit sale 700 paid 200', r.data.total_c === 70000 && r.data.paid_c === 20000);
  r = await api('GET', '/api/orders?q=01000000002', null, owner);
  check('orders search by phone', r.data.length === 1);
  let customers = (await api('GET', '/api/customers', null, owner)).data;
  const sara = customers.find((c) => c.phone === '01000000002');
  check('debt 500', sara.debt_c === 50000);
  await api('POST', `/api/customers/${sara.id}/pay`, { amount: 300 }, cashier);
  customers = (await api('GET', '/api/customers', null, owner)).data;
  check('debt after payment 200', customers.find((c) => c.id === sara.id).debt_c === 20000);
  r = await api('POST', `/api/customers/${sara.id}/pay`, { amount: -10 }, cashier);
  check('negative customer payment rejected', r.status === 400);
  r = await api('POST', `/api/customers/${sara.id}/pay`, { amount: 0 }, cashier);
  check('zero customer payment rejected', r.status === 400);
  r = await api('POST', `/api/customers/${sara.id}/pay`, { amount: 201 }, cashier);
  check('overpayment rejected, balance cannot go negative', r.status === 400);
  customers = (await api('GET', '/api/customers', null, owner)).data;
  check('debt unchanged after rejected payments', customers.find((c) => c.id === sara.id).debt_c === 20000);

  // Coupon 10% min 500: hoodie L 850 -> 765 profit 315
  await api('POST', '/api/offers', { code: 'TEST10', percent: 10, min_total: 500 }, owner);
  r = await api('POST', '/api/orders', { lines: [{ variant_id: hoodieL.id, qty: 1 }], coupon: 'TEST10', pay_method: 'cash' }, cashier);
  check('coupon sale 765', r.data.total_c === 76500);

  // Oversell blocked incl split lines
  r = await api('POST', '/api/orders', { lines: [{ variant_id: hoodieL.id, qty: 99 }], pay_method: 'cash' }, cashier);
  check('oversell blocked', r.status === 409);
  r = await api('POST', '/api/orders', { lines: [{ variant_id: hoodieL.id, qty: 3 }, { variant_id: hoodieL.id, qty: 2 }], pay_method: 'cash' }, cashier);
  check('split-line oversell blocked (stock 4)', r.status === 409);

  r = await api('POST', '/api/orders', { lines: [{ variant_id: teeM.id, qty: 1 }], discount_percent: -10, pay_method: 'cash' }, cashier);
  check('negative discount rejected', r.status === 400);
  r = await api('POST', '/api/orders', { lines: [{ variant_id: teeM.id, qty: 1 }], discount_percent: 101, pay_method: 'cash' }, cashier);
  check('discount over 100 rejected', r.status === 400);
  r = await api('POST', '/api/orders', { lines: [{ variant_id: teeM.id, qty: 1 }], pay_method: 'credit', paid: -50, customer_phone: '01000000009' }, cashier);
  check('negative deposit rejected', r.status === 400);
  r = await api('POST', '/api/orders', { lines: [{ variant_id: teeM.id, qty: 1 }], pay_method: 'credit', paid: 9999, customer_phone: '01000000009' }, cashier);
  check('deposit above total rejected', r.status === 400);

  // Card sale 350 profit 170
  r = await api('POST', '/api/orders', { lines: [{ variant_id: teeL.id, qty: 1 }], pay_method: 'card' }, cashier);
  check('card sale 350', r.data.total_c === 35000);

  // Return flow: sell grey hoodie cash then cashier return blocked, owner return ok
  r = await api('POST', '/api/orders', { lines: [{ variant_id: hoodieGrey.id, qty: 1 }], pay_method: 'cash' }, cashier);
  const retId = r.data.id;
  r = await api('POST', `/api/orders/${retId}/return`, {}, cashier);
  check('cashier return blocked', r.status === 403);
  r = await api('POST', `/api/orders/${retId}/return`, {}, owner);
  check('owner return ok', r.status === 200 && r.data.status === 'returned');
  check('return records refund method/amount', r.data.refund_method === 'cash' && r.data.refund_amount_c === 85000, JSON.stringify({ m: r.data.refund_method, a: r.data.refund_amount_c }));

  // Expense 50, supplier receipt +10 hoodie M (stock 8 -> 18), delete reversal blocked after sale check separately
  r = await api('POST', '/api/expenses', { description: 'ممنوع', amount: 5 }, cashier);
  check('cashier expense create blocked', r.status === 403);
  r = await api('GET', '/api/expenses', null, cashier);
  check('cashier expenses list blocked', r.status === 403);
  r = await api('POST', '/api/expenses', { description: 'سالب', amount: -5 }, owner);
  check('negative expense rejected', r.status === 400);
  await api('POST', '/api/expenses', { description: 'أكياس', amount: 50 }, owner);
  r = await api('POST', '/api/suppliers', { name: 'مورد' }, owner);
  const supId = r.data.id;
  r = await api('POST', '/api/purchases', { supplier_id: supId, description: '10 هودي', amount: 4500, variant_id: hoodieM.id, qty: 10 }, owner);
  const purchaseId = r.data.id;
  let nowItems = (await api('GET', '/api/items', null, owner)).data;
  const stockOf = (id) => nowItems.flatMap((i) => i.variants).find((v) => v.id === id).stock;
  check('supplier receipt stock 8->18', stockOf(hoodieM.id) === 18);
  check('hoodie L stock 4, tee M 6, tee L 1, grey back to 4',
    stockOf(hoodieL.id) === 4 && stockOf(teeM.id) === 6 && stockOf(teeL.id) === 1 && stockOf(hoodieGrey.id) === 4);
  r = await api('DELETE', '/api/purchases/' + purchaseId, null, cashier);
  check('cashier purchase delete blocked', r.status === 403);

  // Stocktake: count hoodie L as 3 instead of 4; cashier apply blocked; owner applies
  r = await api('POST', '/api/stocktakes', {}, cashier);
  check('cashier stocktake create blocked', r.status === 403);
  r = await api('POST', '/api/stocktakes', {}, owner);
  const stId = r.data.id;
  const lines = r.data.lines.map((l) => ({ variant_id: l.variant_id, counted: l.variant_id === hoodieL.id ? 3 : l.system_qty }));
  r = await api('PUT', `/api/stocktakes/${stId}/lines`, { lines }, cashier);
  check('cashier stocktake count entry blocked', r.status === 403);
  const badLines = lines.map((l, i) => (i === 0 ? { ...l, counted: 999 } : i === 1 ? { ...l, counted: -1 } : l));
  r = await api('PUT', `/api/stocktakes/${stId}/lines`, { lines: badLines }, owner);
  check('stocktake lines with bad count rejected 400', r.status === 400);
  r = await api('GET', `/api/stocktakes/${stId}`, null, owner);
  check('failed stocktake save kept no partial counts', r.data.lines.every((l) => l.counted_qty === null));
  await api('PUT', `/api/stocktakes/${stId}/lines`, { lines }, owner);
  r = await api('POST', `/api/stocktakes/${stId}/apply`, {}, cashier);
  check('cashier stocktake apply blocked', r.status === 403);
  r = await api('POST', `/api/stocktakes/${stId}/apply`, {}, owner);
  check('stocktake variance -1 one line', r.data.diff_lines === 1 && r.data.net_diff === -1);
  nowItems = (await api('GET', '/api/items', null, owner)).data;
  check('stocktake applied stock 3', stockOf(hoodieL.id) === 3);

  // Item edit preserves variant barcode
  const beforeBarcode = hoodieM.barcode;
  await api('PUT', '/api/items/' + hoodieId, { name: 'هودي', sale: 850, variants: [{ size: 'M', color: 'أسود', stock: 18 }] }, owner);
  nowItems = (await api('GET', '/api/items', null, owner)).data;
  check('edit preserves barcode', nowItems.flatMap((i) => i.variants).find((v) => v.id === hoodieM.id).barcode === beforeBarcode);

  // Reports reconcile: sales 3345 profit 1455 expenses 50 net 1405
  r = await api('GET', '/api/reports', null, cashier);
  check('cashier reports blocked', r.status === 403);
  r = await api('GET', '/api/reports', null, owner);
  check('sales 3345', r.data.sales_c === 334500, JSON.stringify(r.data));
  check('profit 1455 (630+340+315+170)', r.data.profit_c === 145500);
  check('net profit 1405 after expenses 50', r.data.net_profit_c === 140500);
  check('debt outstanding 200', r.data.debt_c === 20000);
  check('low stock includes tee L (1)', r.data.low_stock.some((v) => v.id === teeL.id));

  // Backup export (no activation/secret), audit present
  r = await api('GET', '/api/backup', null, owner);
  check('backup export has orders, no activation table', r.data.tables.orders.length === 5 && !r.data.tables.activation);
  r = await api('GET', '/api/audit', null, owner);
  check('audit log populated', r.data.length >= 10);

  // Drawer close: expected 500+1530+765+200+300-50=3245 counted 3200 shortage 45
  r = await api('GET', '/api/shifts/current', null, owner);
  check('expected drawer 3245', r.data.expected_c === 324500, String(r.data.expected_c));
  r = await api('POST', '/api/shifts/close', { counted: 3200 }, cashier);
  check('close shortage 45', r.data.expected_c === 324500 && r.data.counted_c === 320000 && r.data.diff_c === -4500);
  r = await api('POST', '/api/orders', { lines: [{ variant_id: teeM.id, qty: 1 }], pay_method: 'cash' }, cashier);
  check('sale on closed shift blocked', r.status === 409);
  const completed = (await api('GET', '/api/orders', null, owner)).data.find((o) => o.status === 'completed');
  r = await api('POST', `/api/orders/${completed.id}/return`, {}, owner);
  check('return without open shift blocked', r.status === 409);
  const backupFile = path.join(tmp, 'data', 'backups', 'hawrs-backup-' + new Date().toISOString().slice(0, 10) + '.json');
  const daily = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
  check('daily backup refreshed through the day', daily.tables.orders.length === 5 && daily.tables.expenses.length === 1 && daily.tables.orders.some((o) => o.refund_amount_c === 85000));

  // ---- Return settlement + drawer expected, fresh shift float 0 ----
  await api('POST', '/api/shifts/open', { float: 0 }, cashier);
  r = await api('POST', '/api/items', { name: 'صنف مرتجع', purchase: 40, sale: 100, variants: [{ size: 'M', color: 'أسود', stock: 20 }] }, owner);
  const retItemId = r.data.id;
  const retVariant = (await api('GET', '/api/items', null, owner)).data.find((i) => i.id === retItemId).variants[0];
  const expectedNow = async () => (await api('GET', '/api/shifts/current', null, owner)).data.expected_c;
  const sellRet = (body) => api('POST', '/api/orders', { lines: [{ variant_id: retVariant.id, qty: 1 }], ...body }, cashier);

  // Credit return after later payment: 100, deposit 20, payment 30 -> refund 50 cash, debt 0
  r = await sellRet({ pay_method: 'credit', paid: 20, customer_name: 'عميل آجل', customer_phone: '01000000077' });
  const creditOrderId = r.data.id;
  customers = (await api('GET', '/api/customers', null, owner)).data;
  const creditCust = customers.find((c) => c.phone === '01000000077');
  await api('POST', `/api/customers/${creditCust.id}/pay`, { amount: 30 }, cashier);
  customers = (await api('GET', '/api/customers', null, owner)).data;
  check('credit debt 50 before return', customers.find((c) => c.id === creditCust.id).debt_c === 5000);
  r = await api('POST', `/api/orders/${creditOrderId}/return`, { refund_amount: 51 }, owner);
  check('refund above actually-paid (50) rejected', r.status === 400);
  r = await api('POST', `/api/orders/${creditOrderId}/return`, {}, owner);
  check('credit return refunds deposit+payments 50 in cash',
    r.status === 200 && r.data.refund_method === 'cash' && r.data.refund_amount_c === 5000 && r.data.paid_before_return_c === 5000,
    JSON.stringify({ m: r.data.refund_method, a: r.data.refund_amount_c }));
  customers = (await api('GET', '/api/customers', null, owner)).data;
  check('credit return leaves debt 0, never negative', customers.find((c) => c.id === creditCust.id).debt_c === 0);
  check('drawer expected 0 after credit return (20+30-50)', (await expectedNow()) === 0);

  // Drawer expected by refund method, same shift
  r = await sellRet({ pay_method: 'cash' });
  await api('POST', `/api/orders/${r.data.id}/return`, { refund_method: 'cash' }, owner);
  check('cash sale -> cash refund: expected 0', (await expectedNow()) === 0);
  r = await sellRet({ pay_method: 'cash' });
  r = await api('POST', `/api/orders/${r.data.id}/return`, { refund_method: 'card' }, owner);
  check('cash sale -> card refund recorded', r.data.refund_method === 'card' && r.data.refund_amount_c === 10000);
  check('cash sale -> card refund: cash stays, expected 100', (await expectedNow()) === 10000);
  r = await sellRet({ pay_method: 'card' });
  await api('POST', `/api/orders/${r.data.id}/return`, {}, owner);
  check('card sale -> card refund: expected still 100', (await expectedNow()) === 10000);
  r = await sellRet({ pay_method: 'card' });
  await api('POST', `/api/orders/${r.data.id}/return`, { refund_method: 'cash' }, owner);
  check('card sale -> cash refund: expected back to 0', (await expectedNow()) === 0);

  // Store-credit refund: deposit 20 returned as credit -> debt -20 (shop owes), cash stays
  r = await sellRet({ pay_method: 'credit', paid: 20, customer_name: 'عميل رصيد', customer_phone: '01000000078' });
  await api('POST', `/api/orders/${r.data.id}/return`, { refund_method: 'credit' }, owner);
  customers = (await api('GET', '/api/customers', null, owner)).data;
  check('store-credit refund leaves -20 customer credit',
    customers.find((c) => c.phone === '01000000078').debt_c === -2000);
  check('store-credit refund keeps deposit cash, expected 20', (await expectedNow()) === 2000);

  // Two credit orders, same customer: first partly paid then returned, then
  // second fully paid and returned. Payments after the first return belong
  // to the second order only; each refund equals what was paid on that
  // order itself (50 then 100), never retroactively absorbed by the first.
  const custByPhone = async (phone) =>
    (await api('GET', '/api/customers', null, owner)).data.find((c) => c.phone === phone);
  r = await sellRet({ pay_method: 'credit', paid: 20, customer_name: 'عميل فاتورتين', customer_phone: '01000000079' });
  const pairFirstId = r.data.id;
  let pairCust = await custByPhone('01000000079');
  await api('POST', `/api/customers/${pairCust.id}/pay`, { amount: 30 }, cashier);
  r = await api('POST', `/api/orders/${pairFirstId}/return`, {}, owner);
  check('pair: first credit return refunds its own 50 (20+30)',
    r.status === 200 && r.data.refund_amount_c === 5000 && r.data.paid_before_return_c === 5000);
  r = await sellRet({ pay_method: 'credit', paid: 20, customer_name: 'عميل فاتورتين', customer_phone: '01000000079' });
  const pairSecondId = r.data.id;
  await api('POST', `/api/customers/${pairCust.id}/pay`, { amount: 80 }, cashier);
  r = await api('POST', `/api/orders/${pairSecondId}/return`, {}, owner);
  check('pair: second credit return refunds its own 100 (20+80), old payments not re-pooled',
    r.status === 200 && r.data.refund_amount_c === 10000 && r.data.paid_before_return_c === 10000,
    JSON.stringify({ refund: r.data.refund_amount_c, paidBefore: r.data.paid_before_return_c }));
  pairCust = await custByPhone('01000000079');
  check('pair: final debt 0 after both settled and returned', pairCust.debt_c === 0);
  check('pair: drawer expected unchanged at 20', (await expectedNow()) === 2000);

  // Same pair fully settled before each return: 100 refunded each time.
  r = await sellRet({ pay_method: 'credit', paid: 20, customer_name: 'عميل تسوية كاملة', customer_phone: '01000000080' });
  const fullFirstId = r.data.id;
  let fullCust = await custByPhone('01000000080');
  await api('POST', `/api/customers/${fullCust.id}/pay`, { amount: 80 }, cashier);
  r = await api('POST', `/api/orders/${fullFirstId}/return`, {}, owner);
  check('full pair: first settled credit return refunds 100',
    r.status === 200 && r.data.refund_amount_c === 10000 && r.data.paid_before_return_c === 10000);
  r = await sellRet({ pay_method: 'credit', paid: 20, customer_name: 'عميل تسوية كاملة', customer_phone: '01000000080' });
  const fullSecondId = r.data.id;
  await api('POST', `/api/customers/${fullCust.id}/pay`, { amount: 80 }, cashier);
  r = await api('POST', `/api/orders/${fullSecondId}/return`, {}, owner);
  check('full pair: second settled credit return refunds 100',
    r.status === 200 && r.data.refund_amount_c === 10000 && r.data.paid_before_return_c === 10000);
  fullCust = await custByPhone('01000000080');
  check('full pair: final debt 0', fullCust.debt_c === 0);

  // ---- Restore validation: incomplete backups rejected, data untouched ----
  const goodBackup = (await api('GET', '/api/backup', null, owner)).data;
  const itemCountBefore = (await api('GET', '/api/items', null, owner)).data.length;
  r = await api('POST', '/api/restore', { app: 'hawrs', tables: {} }, owner);
  check('empty-tables restore rejected 400', r.status === 400);
  const missingTable = JSON.parse(JSON.stringify(goodBackup)); delete missingTable.tables.expenses;
  r = await api('POST', '/api/restore', missingTable, owner);
  check('restore missing a table rejected 400', r.status === 400);
  const brokenRow = JSON.parse(JSON.stringify(goodBackup)); brokenRow.tables.items[0].sale_c = 'x';
  r = await api('POST', '/api/restore', brokenRow, owner);
  check('restore with broken row rejected 400', r.status === 400);
  const noOwner = JSON.parse(JSON.stringify(goodBackup)); noOwner.tables.users = noOwner.tables.users.filter((u) => u.role !== 'owner');
  r = await api('POST', '/api/restore', noOwner, owner);
  check('restore without owner rejected 400', r.status === 400);
  r = await api('GET', '/api/items', null, owner);
  check('rejected restores left data and session intact', r.status === 200 && r.data.length === itemCountBefore);
  await api('POST', '/api/items', { name: 'علامة بعد النسخة', purchase: 1, sale: 2, variants: [] }, owner);
  r = await api('POST', '/api/restore', goodBackup, owner);
  check('valid restore succeeds', r.status === 200 && r.data.ok === true);
  r = await api('GET', '/api/items', null, owner);
  check('restore clears sessions (relogin required)', r.status === 401);
  r = await api('POST', '/api/login', { pin: '1234' });
  const owner2 = r.data.token;
  r = await api('GET', '/api/items', null, owner2);
  check('restored data: marker gone, return item present',
    !r.data.some((i) => i.name === 'علامة بعد النسخة') && r.data.some((i) => i.name === 'صنف مرتجع'));

  // Legacy backup without paid_before_return_c: the pair customer's first
  // return was a 50 store credit (deposit 20 + payment 30), the second a
  // 100 cash refund (deposit 20 + payment 80). Restoring must recompute
  // paid_before_return_c FIFO up to each returned_at (5000 then 10000),
  // leaving exactly the 50 store credit as debt -5000, not -8000.
  const legacyBackup = JSON.parse(JSON.stringify(goodBackup));
  for (const o of legacyBackup.tables.orders) delete o.paid_before_return_c;
  const legacyCust = legacyBackup.tables.customers.find((c) => c.phone === '01000000079');
  const legacyOrders = legacyBackup.tables.orders
    .filter((o) => o.customer_id === legacyCust.id).sort((a, b) => a.id - b.id);
  const legacyPayments = legacyBackup.tables.customer_payments
    .filter((p) => p.customer_id === legacyCust.id).sort((a, b) => a.id - b.id);
  legacyOrders[0].refund_method = 'credit';
  legacyPayments[0].created_at = '2026-01-01T10:00:00.000Z';
  legacyOrders[0].returned_at = '2026-01-01T11:00:00.000Z';
  legacyPayments[1].created_at = '2026-01-01T12:00:00.000Z';
  legacyOrders[1].returned_at = '2026-01-01T13:00:00.000Z';
  r = await api('POST', '/api/restore', legacyBackup, owner2);
  check('legacy backup without paid_before_return_c restores', r.status === 200 && r.data.ok === true);
  r = await api('POST', '/api/login', { pin: '1234' });
  const owner3 = r.data.token;
  const legacyRestored = (await api('GET', '/api/orders?q=01000000079', null, owner3)).data
    .sort((a, b) => a.id - b.id);
  check('legacy restore backfills paid_before_return_c FIFO (5000 then 10000)',
    legacyRestored.length === 2 &&
    legacyRestored[0].paid_before_return_c === 5000 &&
    legacyRestored[1].paid_before_return_c === 10000,
    JSON.stringify(legacyRestored.map((o) => o.paid_before_return_c)));
  customers = (await api('GET', '/api/customers', null, owner3)).data;
  check('legacy restore debt is exactly -50 store credit',
    customers.find((c) => c.phone === '01000000079').debt_c === -5000,
    String(customers.find((c) => c.phone === '01000000079').debt_c));

  // Legacy database migration: an orders table predating the column gains
  // it on open, and the returned credit order is backfilled FIFO up to its
  // returned_at (deposit 20 + payment 30 = 5000; a later 80 payment for a
  // second order does not leak into the first).
  const { DatabaseSync } = require('node:sqlite');
  const { openDb } = require('../src/db');
  const legacyDir = path.join(tmp, 'legacy-db');
  fs.mkdirSync(legacyDir, { recursive: true });
  const rawDb = new DatabaseSync(path.join(legacyDir, 'hawrs.db'));
  rawDb.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, phone TEXT UNIQUE, address TEXT, created_at TEXT NOT NULL);
    CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice TEXT UNIQUE NOT NULL, shift_id INTEGER, user_id INTEGER, customer_id INTEGER, customer_name TEXT, customer_phone TEXT,
      subtotal_c INTEGER NOT NULL, discount_c INTEGER NOT NULL DEFAULT 0, coupon_code TEXT, tax_c INTEGER NOT NULL DEFAULT 0, total_c INTEGER NOT NULL, cogs_c INTEGER NOT NULL, profit_c INTEGER NOT NULL,
      pay_method TEXT NOT NULL, paid_c INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'completed',
      return_shift_id INTEGER, returned_at TEXT, refund_method TEXT, refund_amount_c INTEGER, created_at TEXT NOT NULL);
    CREATE TABLE customer_payments (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, shift_id INTEGER, amount_c INTEGER NOT NULL, created_at TEXT NOT NULL);`);
  rawDb.prepare("INSERT INTO customers(id,name,phone,created_at) VALUES (1,'قديم','01000000081','2026-01-01T09:00:00.000Z')").run();
  rawDb.prepare(`INSERT INTO orders(id,invoice,customer_id,subtotal_c,total_c,cogs_c,profit_c,pay_method,paid_c,status,returned_at,refund_method,refund_amount_c,created_at)
    VALUES (1,'INV-9001',1,10000,10000,4000,6000,'credit',2000,'returned','2026-01-01T11:00:00.000Z','credit',5000,'2026-01-01T09:30:00.000Z'),
           (2,'INV-9002',1,10000,10000,4000,6000,'credit',2000,'completed',NULL,NULL,NULL,'2026-01-01T12:30:00.000Z')`).run();
  rawDb.prepare(`INSERT INTO customer_payments(customer_id,amount_c,created_at) VALUES
    (1,3000,'2026-01-01T10:00:00.000Z'),(1,8000,'2026-01-01T12:00:00.000Z')`).run();
  rawDb.close();
  const migratedDb = openDb(legacyDir);
  const migratedOrder = migratedDb.prepare('SELECT paid_before_return_c FROM orders WHERE id=1').get();
  check('legacy DB migration adds column and backfills 5000 up to returned_at',
    migratedOrder.paid_before_return_c === 5000, String(migratedOrder.paid_before_return_c));
  migratedDb.close();

  // Restart stays activated, data persists
  await new Promise((res) => server.close(res));
  try { dbHandle.close(); } catch {}
  await start();
  r = await api('GET', '/api/status');
  check('restart stays activated', r.data.activated === true && r.data.has_owner === true);
  r = await api('POST', '/api/login', { pin: '1234' });
  check('restart login + data persists', !!r.data.token);
  await new Promise((res) => server.close(res));
  try { dbHandle.close(); } catch {}
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  console.log(`\nALL ${passed} CHECKS PASSED. Test data cleaned.`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
