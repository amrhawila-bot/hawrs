'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { openDb, backfillPaidBeforeReturn } = require('./db');
const { machineId, verifyActivationCode } = require('./license');

const now = () => new Date().toISOString();
const toC = (v) => Math.round(Number(v || 0) * 100);
const finiteNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const hashPin = (pin) => { const s = crypto.randomBytes(16).toString('hex'); return s + ':' + crypto.scryptSync(String(pin), s, 32).toString('hex'); };
const checkPin = (pin, stored) => { const [s, h] = String(stored).split(':'); return !!h && crypto.timingSafeEqual(Buffer.from(crypto.scryptSync(String(pin), s, 32).toString('hex')), Buffer.from(h)); };

function createServer(dataDir) {
  const db = openDb(dataDir);
  const sessions = new Map();
  const MID = machineId();

  const q = (sql, ...p) => db.prepare(sql).all(...p);
  const one = (sql, ...p) => db.prepare(sql).get(...p);
  const run = (sql, ...p) => db.prepare(sql).run(...p);
  const audit = (user, action, details) => run('INSERT INTO audit(user_name,action,details,created_at) VALUES (?,?,?,?)', user ? user.name : null, action, details || null, now());
  const setting = (k) => { const r = one('SELECT value FROM settings WHERE key=?', k); return r ? r.value : null; };
  const isActivated = () => { const r = one('SELECT * FROM activation WHERE id=1'); return !!(r && r.machine_id === MID && verifyActivationCode(r.code, MID)); };
  const openShift = () => one('SELECT * FROM shifts WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1') || null;
  function validPhoto(photo) {
    if (photo === undefined || photo === null || photo === '') return null;
    if (typeof photo !== 'string' || !/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(photo)) throw httpErr(400, 'صورة الصنف غير صالحة');
    return photo;
  }
  function validMoney(v, label, { min = 0, allowZero = true } = {}) {
    const n = finiteNum(v ?? 0);
    if (n === null || n < min || (!allowZero && n === 0)) throw httpErr(400, label + ' غير صالح');
    return n;
  }
  function validPercent(v, label) {
    const n = finiteNum(v ?? 0);
    if (n === null || n < 0 || n > 100) throw httpErr(400, label + ' لازم تكون من 0 لـ 100');
    return n;
  }
  function validStock(v) {
    const n = Number(v ?? 0);
    if (!Number.isInteger(n) || n < 0) throw httpErr(400, 'المخزون لازم يكون عددًا صحيحًا صفر أو أكتر');
    return n;
  }

  // Run fn in one transaction: any error rolls back every write fn made,
  // so a rejected request never leaves a partial save behind.
  function tx(fn) {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  function expectedCash(shift) {
    // Drawer cash = actual cash in minus actual cash out during this shift,
    // whatever the order's current status:
    //  in : cash-sale totals and credit-sale deposits received in this shift
    //       (a later return does not erase that the cash was received),
    //       plus customer debt payments (cash) in this shift;
    //  out: expenses, plus refunds actually paid in cash in this shift.
    // A card refund never touches the drawer, so a cash sale refunded to a
    // card leaves its cash in the drawer; a card sale refunded in cash takes
    // cash out. Legacy returns without refund fields fall back to the
    // original pay method / amount actually paid.
    const cashIn = one(`SELECT COALESCE(SUM(CASE WHEN pay_method='cash' THEN total_c
      WHEN pay_method='credit' THEN paid_c ELSE 0 END),0) s FROM orders WHERE shift_id=?`, shift.id).s;
    const payments = one('SELECT COALESCE(SUM(amount_c),0) s FROM customer_payments WHERE shift_id=?', shift.id).s;
    const expenses = one('SELECT COALESCE(SUM(amount_c),0) s FROM expenses WHERE shift_id=?', shift.id).s;
    const cashRefunds = one(`SELECT COALESCE(SUM(COALESCE(refund_amount_c,
      CASE WHEN pay_method='credit' THEN paid_c ELSE total_c END)),0) s
      FROM orders WHERE return_shift_id=? AND COALESCE(refund_method,pay_method)='cash'`, shift.id).s;
    return shift.float_c + cashIn + payments - expenses - cashRefunds;
  }

  // Customer debt (piasters) as a SQL expression over a customer-id expression.
  // Completed credit sales add (total - deposit); every debt payment subtracts.
  // A returned/exchanged credit sale no longer adds its balance, so its
  // settlement must be added back or the payments would drive debt negative:
  //  - refunded in cash/card: the customer got refund_amount back, so add
  //    (refund_amount - deposit); any shortfall stays as shop-owes-customer.
  //  - refunded as store credit: add (payments allocated to that order -
  //    refund_amount), leaving exactly the granted credit as negative debt.
  // paid_before_return_c (deposit + allocated payments) is recorded at return.
  function debtExpr(cust) {
    return `(COALESCE((SELECT SUM(total_c-paid_c) FROM orders WHERE customer_id=${cust} AND pay_method='credit' AND status='completed'),0)
      - COALESCE((SELECT SUM(amount_c) FROM customer_payments WHERE customer_id=${cust}),0)
      + COALESCE((SELECT SUM(CASE WHEN refund_method='credit'
          THEN COALESCE(paid_before_return_c,paid_c)-paid_c-COALESCE(refund_amount_c,paid_c)
          ELSE COALESCE(refund_amount_c,paid_c)-paid_c END)
        FROM orders WHERE customer_id=${cust} AND pay_method='credit' AND status IN ('returned','exchanged')),0))`;
  }
  // Debt payments carry no order link (the UI pays the customer's total debt),
  // so allocate them FIFO to the customer's credit orders, oldest first.
  // A returned/exchanged order consumes only the payments recorded against
  // it at its return (paid_before_return_c minus its deposit), never its
  // full unpaid balance: payments made after that return belong to later
  // orders, not retroactively to the returned one.
  function allocatedPayments(order) {
    if (!order.customer_id) return 0;
    let pool = one('SELECT COALESCE(SUM(amount_c),0) s FROM customer_payments WHERE customer_id=?', order.customer_id).s;
    for (const o of q("SELECT id,total_c,paid_c,status,paid_before_return_c FROM orders WHERE customer_id=? AND pay_method='credit' ORDER BY id", order.customer_id)) {
      const cap = Math.max(o.total_c - o.paid_c, 0);
      if (o.id === order.id) return Math.min(cap, pool);
      const consumption = (o.status === 'returned' || o.status === 'exchanged')
        ? Math.min(Math.max((o.paid_before_return_c ?? o.paid_c) - o.paid_c, 0), cap)
        : cap;
      pool -= Math.min(consumption, pool);
    }
    return 0;
  }

  function dailyBackup() {
    try {
      const dir = path.join(dataDir, 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'hawrs-backup-' + new Date().toISOString().slice(0, 10) + '.json');
      const tmpFile = file + '.tmp';
      fs.writeFileSync(tmpFile, JSON.stringify(exportData(), null, 1));
      fs.renameSync(tmpFile, file);
    } catch (e) { console.error('backup failed', e.message); }
  }
  const TABLES = ['users','settings','items','variants','customers','shifts','orders','order_items','customer_payments','suppliers','purchases','expenses','offers','stocktakes','stocktake_lines','audit','counters'];
  function exportData() {
    const data = { app: 'hawrs', version: 1, exported_at: now(), tables: {} };
    for (const t of TABLES) data.tables[t] = q('SELECT * FROM ' + t);
    return data;
  }
  // Validate a backup completely BEFORE touching current data: structure,
  // every required table, row/column shapes and types, primary-key
  // uniqueness, an owner account, counters, and cross-table references.
  // Anything incomplete is rejected with current data untouched.
  function validateBackup(data) {
    const bad = (msg) => { throw httpErr(400, 'ملف نسخة غير صالح: ' + msg); };
    if (!data || typeof data !== 'object' || Array.isArray(data)) bad('ليست نسخة حورص');
    if (data.app !== 'hawrs') bad('ليست نسخة حورص');
    if (data.version !== 1) bad('إصدار النسخة غير مدعوم');
    if (!data.tables || typeof data.tables !== 'object' || Array.isArray(data.tables)) bad('لا توجد جداول');
    for (const t of Object.keys(data.tables)) if (!TABLES.includes(t)) bad('جدول غير معروف: ' + t);
    const ids = {};
    for (const t of TABLES) {
      const rows = data.tables[t];
      if (!Array.isArray(rows)) bad('جدول ناقص أو غير صالح: ' + t);
      const cols = q(`PRAGMA table_info(${t})`);
      const byName = new Map(cols.map((c) => [c.name, c]));
      const pk = cols.filter((c) => c.pk).map((c) => c.name);
      const seenPk = new Set();
      ids[t] = new Set();
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) bad('سطر غير صالح في ' + t);
        for (const k of Object.keys(row)) if (!byName.has(k)) bad(`عمود غير معروف ${t}.${k}`);
        for (const c of cols) {
          const v = row[c.name];
          if (v === undefined) {
            // Older backups may miss columns added later; only nullable or
            // defaulted columns may be absent.
            if (c.notnull && c.dflt_value === null) bad(`عمود مطلوب ناقص ${t}.${c.name}`);
            continue;
          }
          if (v === null) { if (c.notnull) bad(`قيمة فارغة في عمود مطلوب ${t}.${c.name}`); continue; }
          if (/INT/.test(c.type)) { if (!Number.isInteger(v)) bad(`قيمة غير صحيحة في ${t}.${c.name}`); }
          else if (typeof v !== 'string') bad(`قيمة غير نصية في ${t}.${c.name}`);
        }
        if (pk.length) {
          const key = pk.map((k) => String(row[k])).join('|');
          if (seenPk.has(key)) bad('مفتاح مكرر في ' + t);
          seenPk.add(key);
          if (pk.length === 1) ids[t].add(row[pk[0]]);
        }
      }
    }
    if (!data.tables.users.some((u) => u.role === 'owner')) bad('لا يوجد حساب صاحب محل');
    for (const u of data.tables.users) if (!['owner', 'cashier'].includes(u.role)) bad('دور مستخدم غير صالح');
    const counterKeys = new Set(data.tables.counters.map((c) => c.key));
    if (!counterKeys.has('invoice') || !counterKeys.has('barcode')) bad('عدادات ناقصة');
    for (const o of data.tables.orders) {
      if (!['cash', 'card', 'credit'].includes(o.pay_method)) bad('طريقة دفع غير صالحة');
      if (o.status !== undefined && !['completed', 'returned', 'exchanged'].includes(o.status)) bad('حالة فاتورة غير صالحة');
    }
    const ref = (table, col, target) => {
      for (const row of data.tables[table]) {
        const v = row[col];
        if (v !== null && v !== undefined && !ids[target].has(v)) bad(`مرجع مكسور ${table}.${col}`);
      }
    };
    ref('variants', 'item_id', 'items');
    ref('shifts', 'user_id', 'users');
    ref('orders', 'shift_id', 'shifts'); ref('orders', 'user_id', 'users');
    ref('orders', 'customer_id', 'customers'); ref('orders', 'return_shift_id', 'shifts');
    ref('order_items', 'order_id', 'orders'); ref('order_items', 'variant_id', 'variants');
    ref('customer_payments', 'customer_id', 'customers'); ref('customer_payments', 'shift_id', 'shifts');
    ref('purchases', 'supplier_id', 'suppliers'); ref('purchases', 'variant_id', 'variants');
    ref('expenses', 'shift_id', 'shifts');
    ref('stocktake_lines', 'stocktake_id', 'stocktakes'); ref('stocktake_lines', 'variant_id', 'variants');
  }
  function importData(data) {
    validateBackup(data);
    tx(() => {
      for (const t of [...TABLES].reverse()) run('DELETE FROM ' + t);
      for (const t of TABLES) {
        for (const row of data.tables[t]) {
          const cols = Object.keys(row);
          run(`INSERT INTO ${t}(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...cols.map((c) => row[c]));
        }
      }
      // A legacy backup may predate paid_before_return_c; recompute it for
      // returned credit orders (FIFO up to each returned_at) inside the
      // same transaction so restored debt balances are correct.
      backfillPaidBeforeReturn(db);
    });
  }

  const routes = [];
  const route = (method, pattern, fn, opts = {}) => routes.push({ method, parts: pattern.split('/').filter(Boolean), fn, opts });

  // ---- public / activation ----
  route('GET', '/api/status', () => ({ activated: isActivated(), machine_id: MID, has_owner: !!one("SELECT id FROM users WHERE role='owner'"), store_name: setting('store_name') }), { public: true });
  route('POST', '/api/activate', (b) => {
    if (!verifyActivationCode(b.code || '', MID)) throw httpErr(403, 'كود التفعيل غير صحيح لهذا الجهاز');
    run('INSERT OR REPLACE INTO activation(id,machine_id,code,activated_at) VALUES (1,?,?,?)', MID, String(b.code).trim(), now());
    audit(null, 'تفعيل البرنامج', MID);
    return { activated: true };
  }, { public: true });
  route('POST', '/api/setup', (b) => {
    if (one("SELECT id FROM users WHERE role='owner'")) throw httpErr(409, 'حساب صاحب المحل موجود بالفعل');
    validPin(b.pin);
    const r = run('INSERT INTO users(name,role,pin_hash,created_at) VALUES (?,?,?,?)', b.name || 'صاحب المحل', 'owner', hashPin(b.pin), now());
    audit({ name: b.name }, 'إنشاء حساب صاحب المحل');
    return login(Number(r.lastInsertRowid));
  });
  route('POST', '/api/login', (b) => {
    for (const u of q('SELECT * FROM users')) if (checkPin(b.pin || '', u.pin_hash)) { audit(u, 'دخول'); return login(u.id); }
    throw httpErr(401, 'الرقم السري غير صحيح');
  });
  function login(userId) {
    const u = one('SELECT id,name,role FROM users WHERE id=?', userId);
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, u);
    return { token, user: u };
  }
  function validPin(pin) { if (!/^\d{4,8}$/.test(String(pin || ''))) throw httpErr(400, 'الرقم السري من 4 لـ 8 أرقام'); }

  route('GET', '/api/me', (b, u) => ({ user: u, shift: openShift(), settings: settingsObj() }));
  function settingsObj() { const o = {}; for (const r of q('SELECT * FROM settings')) o[r.key] = r.value; return o; }
  route('PUT', '/api/settings', (b, u) => { ownerOnly(u); for (const [k, v] of Object.entries(b)) run('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)', k, String(v)); audit(u, 'تعديل الإعدادات'); return settingsObj(); });

  route('GET', '/api/users', (b, u) => { ownerOnly(u); return q('SELECT id,name,role FROM users'); });
  route('POST', '/api/users', (b, u) => {
    ownerOnly(u); validPin(b.pin);
    for (const x of q('SELECT * FROM users')) if (checkPin(b.pin, x.pin_hash)) throw httpErr(409, 'الرقم السري مستخدم لحساب آخر');
    const r = run('INSERT INTO users(name,role,pin_hash,created_at) VALUES (?,?,?,?)', b.name, b.role === 'owner' ? 'owner' : 'cashier', hashPin(b.pin), now());
    audit(u, 'إضافة مستخدم', b.name);
    return { id: Number(r.lastInsertRowid) };
  });

  // ---- items / variants ----
  function itemsFor(u) {
    return q('SELECT * FROM items ORDER BY id DESC').map((it) => ({
      ...it, purchase_c: u.role === 'owner' ? it.purchase_c : 0,
      variants: q('SELECT * FROM variants WHERE item_id=? ORDER BY size,color', it.id),
    }));
  }
  route('GET', '/api/items', (b, u) => itemsFor(u));
  // Validate every variant before any write, so one bad line rejects the
  // whole request instead of saving the lines before it.
  function validVariants(variants) {
    if (variants === undefined) return [];
    if (!Array.isArray(variants)) throw httpErr(400, 'المقاسات والألوان غير صالحة');
    return variants.map((v) => {
      if (!v || typeof v !== 'object' || !String(v.size || '').trim() || !String(v.color || '').trim())
        throw httpErr(400, 'كل مقاس/لون لازم يكون له مقاس ولون');
      return { size: String(v.size), color: String(v.color), stock: v.stock === undefined ? undefined : validStock(v.stock) };
    });
  }
  route('POST', '/api/items', (b, u) => {
    ownerOnly(u);
    if (!String(b.name || '').trim()) throw httpErr(400, 'اسم الصنف مطلوب');
    const photo = validPhoto(b.photo);
    const purchaseC = toC(validMoney(b.purchase, 'سعر الشراء'));
    const saleC = toC(validMoney(b.sale, 'سعر البيع'));
    const variants = validVariants(b.variants).map((v) => ({ ...v, stock: v.stock ?? 0 }));
    const itemId = tx(() => {
      const r = run('INSERT INTO items(name,photo,purchase_c,sale_c,created_at) VALUES (?,?,?,?,?)', b.name, photo, purchaseC, saleC, now());
      const id = Number(r.lastInsertRowid);
      for (const v of variants) addVariant(id, v);
      return id;
    });
    audit(u, 'إضافة صنف', b.name);
    return { id: itemId };
  });
  function addVariant(itemId, v) {
    run("UPDATE counters SET value=value+1 WHERE key='barcode'");
    const code = String(one("SELECT value FROM counters WHERE key='barcode'").value);
    const r = run('INSERT INTO variants(item_id,size,color,stock,barcode) VALUES (?,?,?,?,?)', itemId, v.size, v.color, validStock(v.stock), code);
    return Number(r.lastInsertRowid);
  }
  route('PUT', '/api/items/:id', (b, u, p) => {
    ownerOnly(u);
    const it = one('SELECT * FROM items WHERE id=?', p.id); if (!it) throw httpErr(404, 'الصنف غير موجود');
    // Validate the whole request first; only then write, in one transaction.
    if (b.name !== undefined && !String(b.name).trim()) throw httpErr(400, 'اسم الصنف مطلوب');
    const name = b.name ?? it.name;
    const photo = b.photo === undefined ? it.photo : validPhoto(b.photo);
    const purchaseC = b.purchase !== undefined ? toC(validMoney(b.purchase, 'سعر الشراء')) : it.purchase_c;
    const saleC = b.sale !== undefined ? toC(validMoney(b.sale, 'سعر البيع')) : it.sale_c;
    const variants = validVariants(b.variants);
    tx(() => {
      run('UPDATE items SET name=?,photo=?,purchase_c=?,sale_c=? WHERE id=?', name, photo, purchaseC, saleC, p.id);
      // Preserve existing variant ids/barcodes (printed labels stay valid); add new combos only.
      for (const v of variants) {
        const ex = one('SELECT * FROM variants WHERE item_id=? AND size=? AND color=?', p.id, v.size, v.color);
        if (ex) run('UPDATE variants SET stock=? WHERE id=?', v.stock ?? ex.stock, ex.id);
        else addVariant(Number(p.id), { ...v, stock: v.stock ?? 0 });
      }
    });
    audit(u, 'تعديل صنف', name);
    return { ok: true };
  });
  route('DELETE', '/api/items/:id', (b, u, p) => {
    ownerOnly(u);
    run('DELETE FROM variants WHERE item_id=?', p.id); run('DELETE FROM items WHERE id=?', p.id);
    audit(u, 'حذف صنف', String(p.id)); return { ok: true };
  });

  // ---- shifts ----
  route('GET', '/api/shifts/current', () => { const s = openShift(); return s ? { ...s, expected_c: expectedCash(s) } : null; });
  route('GET', '/api/shifts', () => q('SELECT * FROM shifts ORDER BY id DESC LIMIT 60'));
  route('POST', '/api/shifts/open', (b, u) => {
    if (openShift()) throw httpErr(409, 'في وردية مفتوحة بالفعل');
    const r = run('INSERT INTO shifts(user_id,opened_at,float_c) VALUES (?,?,?)', u.id, now(), toC(validMoney(b.float, 'عهدة الوردية')));
    audit(u, 'فتح وردية', 'عهدة ' + (b.float || 0));
    return one('SELECT * FROM shifts WHERE id=?', Number(r.lastInsertRowid));
  });
  route('POST', '/api/shifts/close', (b, u) => {
    const s = openShift(); if (!s) throw httpErr(409, 'لا توجد وردية مفتوحة');
    const expected = expectedCash(s); const counted = toC(validMoney(b.counted, 'المبلغ المعدود'));
    run('UPDATE shifts SET closed_at=?,expected_c=?,counted_c=?,diff_c=? WHERE id=?', now(), expected, counted, counted - expected, s.id);
    audit(u, 'قفل وردية', `متوقع ${expected / 100} معدود ${counted / 100} فرق ${(counted - expected) / 100}`);
    return one('SELECT * FROM shifts WHERE id=?', s.id);
  });

  // ---- orders / POS ----
  route('POST', '/api/orders', (b, u) => {
    const shift = openShift(); if (!shift) throw httpErr(409, 'افتح وردية الأول');
    if (!b.lines || !b.lines.length) throw httpErr(400, 'الفاتورة فاضية');
    const agg = new Map();
    for (const l of b.lines) {
      const qty = Number(l.qty);
      if (!Number.isInteger(qty) || qty <= 0) throw httpErr(400, 'كمية كل صنف لازم تكون عددًا صحيحًا أكبر من صفر');
      agg.set(Number(l.variant_id), (agg.get(Number(l.variant_id)) || 0) + qty);
    }
    let subtotal = 0, cogs = 0; const lines = [];
    for (const [vid, qty] of agg) {
      const v = one('SELECT v.*,i.name item_name,i.sale_c,i.purchase_c FROM variants v JOIN items i ON i.id=v.item_id WHERE v.id=?', vid);
      if (!v) throw httpErr(404, 'مقاس/لون غير موجود');
      if (qty <= 0 || qty > v.stock) throw httpErr(409, `المخزون لا يكفي: ${v.item_name} ${v.size} ${v.color} المتاح ${v.stock}`);
      subtotal += v.sale_c * qty; cogs += v.purchase_c * qty;
      lines.push({ v, qty });
    }
    let discount = Math.round(subtotal * validPercent(b.discount_percent, 'نسبة الخصم') / 100);
    let couponCode = null;
    if (b.coupon) {
      const offer = one('SELECT * FROM offers WHERE code=? AND active=1', String(b.coupon).trim());
      if (!offer) throw httpErr(404, 'الكوبون غير موجود');
      if (subtotal < offer.min_total_c) throw httpErr(409, 'الفاتورة أقل من حد الكوبون');
      discount += Math.round((subtotal - discount) * offer.percent / 100);
      couponCode = offer.code;
    }
    const taxPercent = validPercent(setting('tax_percent') || 0, 'نسبة الضريبة');
    const tax = Math.round((subtotal - discount) * taxPercent / 100);
    const total = subtotal - discount + tax;
    const profit = total - tax - cogs;
    const method = ['cash', 'card', 'credit'].includes(b.pay_method) ? b.pay_method : 'cash';
    let paid = total;
    if (method === 'credit') {
      paid = toC(validMoney(b.paid, 'المقدم'));
      if (paid > total) throw httpErr(400, 'المقدم أكبر من إجمالي الفاتورة');
    } else if (b.paid !== undefined && finiteNum(b.paid) !== null && Number(b.paid) < 0) {
      throw httpErr(400, 'المبلغ المدفوع لا يمكن يكون سالب');
    }
    let customerId = null;
    let invoice = null;
    db.exec('BEGIN');
    try {
      if (b.customer_phone) {
        const ex = one('SELECT * FROM customers WHERE phone=?', b.customer_phone);
        if (ex) { customerId = ex.id; run('UPDATE customers SET name=COALESCE(?,name),address=COALESCE(?,address) WHERE id=?', b.customer_name || null, b.customer_address || null, ex.id); }
        else customerId = Number(run('INSERT INTO customers(name,phone,address,created_at) VALUES (?,?,?,?)', b.customer_name || null, b.customer_phone, b.customer_address || null, now()).lastInsertRowid);
      }
      run("UPDATE counters SET value=value+1 WHERE key='invoice'");
      invoice = 'INV-' + one("SELECT value FROM counters WHERE key='invoice'").value;
      const r = run(`INSERT INTO orders(invoice,shift_id,user_id,customer_id,customer_name,customer_phone,subtotal_c,discount_c,coupon_code,tax_c,total_c,cogs_c,profit_c,pay_method,paid_c,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, invoice, shift.id, u.id, customerId, b.customer_name || null, b.customer_phone || null,
        subtotal, discount, couponCode, tax, total, cogs, profit, method, paid, now());
      const oid = Number(r.lastInsertRowid);
      for (const { v, qty } of lines) {
        run('INSERT INTO order_items(order_id,variant_id,item_name,size,color,qty,price_c,purchase_c) VALUES (?,?,?,?,?,?,?,?)', oid, v.id, v.item_name, v.size, v.color, qty, v.sale_c, v.purchase_c);
        run('UPDATE variants SET stock=stock-? WHERE id=?', qty, v.id);
      }
      db.exec('COMMIT');
      audit(u, 'بيعة', invoice + ' ' + total / 100);
      return orderDetail(oid, u);
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  });
  function orderDetail(id, u) {
    const o = one('SELECT * FROM orders WHERE id=?', id); if (!o) throw httpErr(404, 'الفاتورة غير موجودة');
    const items = q('SELECT * FROM order_items WHERE order_id=?', id);
    if (u.role !== 'owner') { o.cogs_c = 0; o.profit_c = 0; items.forEach((i) => i.purchase_c = 0); }
    return { ...o, items, settings: settingsObj() };
  }
  route('GET', '/api/orders', (b, u, p, query) => {
    const term = '%' + (query.get('q') || '') + '%';
    const rows = q('SELECT * FROM orders WHERE invoice LIKE ? OR customer_phone LIKE ? OR customer_name LIKE ? ORDER BY id DESC LIMIT 200', term, term, term);
    if (u.role !== 'owner') rows.forEach((o) => { o.cogs_c = 0; o.profit_c = 0; });
    return rows;
  });
  route('GET', '/api/orders/:id', (b, u, p) => orderDetail(p.id, u));
  route('POST', '/api/orders/:id/return', (b, u, p) => {
    ownerOnly(u);
    const o = one('SELECT * FROM orders WHERE id=?', p.id); if (!o) throw httpErr(404, 'الفاتورة غير موجودة');
    if (o.status !== 'completed') throw httpErr(409, 'الفاتورة مرتجعة بالفعل');
    const shift = openShift();
    if (!shift) throw httpErr(409, 'افتح وردية الأول قبل تنفيذ المرتجع');
    // Money actually paid on this invoice: for a credit sale that is the
    // deposit plus later debt payments allocated to it (FIFO), not just the
    // deposit. The deposit/payments were cash, so a credit return refunds
    // cash by default; 'credit' remains available as store credit.
    const paidBeforeReturn = o.pay_method === 'credit'
      ? Math.min(o.total_c, o.paid_c + allocatedPayments(o)) : o.total_c;
    const refundMethod = b.refund_method === undefined
      ? (o.pay_method === 'credit' ? 'cash' : o.pay_method) : b.refund_method;
    if (!['cash', 'card', 'credit'].includes(refundMethod)) throw httpErr(400, 'طريقة الاسترداد غير صالحة');
    const maxRefund = paidBeforeReturn;
    const refundAmount = b.refund_amount === undefined ? maxRefund : toC(validMoney(b.refund_amount, 'مبلغ الاسترداد'));
    if (refundAmount > maxRefund) throw httpErr(400, 'مبلغ الاسترداد أكبر من المدفوع في الفاتورة');
    tx(() => {
      for (const i of q('SELECT * FROM order_items WHERE order_id=?', o.id))
        if (i.variant_id) run('UPDATE variants SET stock=stock+? WHERE id=?', i.qty, i.variant_id);
      run('UPDATE orders SET status=?,return_shift_id=?,returned_at=?,refund_method=?,refund_amount_c=?,paid_before_return_c=? WHERE id=?',
        b.exchange ? 'exchanged' : 'returned', shift.id, now(), refundMethod, refundAmount, paidBeforeReturn, o.id);
    });
    audit(u, b.exchange ? 'استبدال' : 'مرتجع', `${o.invoice} استرداد ${refundAmount / 100} ${refundMethod}`);
    return orderDetail(o.id, u);
  });

  // ---- customers / debts ----
  route('GET', '/api/customers', () => q(`SELECT c.*, ${debtExpr('c.id')} AS debt_c
    FROM customers c ORDER BY c.id DESC`));
  route('POST', '/api/customers/:id/pay', (b, u, p) => {
    const shift = openShift(); if (!shift) throw httpErr(409, 'افتح وردية الأول');
    const customer = one('SELECT * FROM customers WHERE id=?', p.id);
    if (!customer) throw httpErr(404, 'العميل غير موجود');
    const amount = toC(validMoney(b.amount, 'مبلغ السداد', { allowZero: false }));
    const debt = one(`SELECT ${debtExpr('?')} AS debt_c`, p.id, p.id, p.id).debt_c;
    if (debt <= 0) throw httpErr(409, 'لا يوجد مبلغ مستحق على العميل');
    if (amount > debt) throw httpErr(400, `السداد أكبر من المستحق على العميل (${debt / 100} جنيه)`);
    run('INSERT INTO customer_payments(customer_id,shift_id,amount_c,created_at) VALUES (?,?,?,?)', p.id, shift.id, amount, now());
    audit(u, 'سداد آجل', String(amount / 100));
    return { ok: true, debt_c: debt - amount };
  });

  // ---- suppliers / purchases / expenses / offers ----
  route('GET', '/api/suppliers', (b, u) => { ownerOnly(u); return { suppliers: q('SELECT * FROM suppliers'), purchases: q('SELECT * FROM purchases ORDER BY id DESC LIMIT 100') }; });
  route('POST', '/api/suppliers', (b, u) => { ownerOnly(u); const r = run('INSERT INTO suppliers(name,phone) VALUES (?,?)', b.name, b.phone || null); return { id: Number(r.lastInsertRowid) }; });
  route('POST', '/api/purchases', (b, u) => {
    ownerOnly(u);
    const qty = validStock(b.qty || 0);
    const r = run('INSERT INTO purchases(supplier_id,description,amount_c,variant_id,qty,created_at) VALUES (?,?,?,?,?,?)',
      b.supplier_id || null, b.description || null, toC(validMoney(b.amount, 'مبلغ المشتريات')), b.variant_id || null, qty, now());
    if (b.variant_id && qty > 0) run('UPDATE variants SET stock=stock+? WHERE id=?', qty, b.variant_id);
    audit(u, 'مشتريات/استلام مخزون', `${b.description || ''} ${b.amount || 0}`);
    return { id: Number(r.lastInsertRowid) };
  });
  route('DELETE', '/api/purchases/:id', (b, u, p) => {
    ownerOnly(u);
    const pur = one('SELECT * FROM purchases WHERE id=?', p.id); if (!pur) throw httpErr(404, 'غير موجود');
    if (pur.variant_id && pur.qty > 0) {
      const v = one('SELECT * FROM variants WHERE id=?', pur.variant_id);
      if (!v || v.stock < pur.qty) throw httpErr(409, 'جزء من البضاعة اتباع، لا يمكن حذف الاستلام');
      run('UPDATE variants SET stock=stock-? WHERE id=?', pur.qty, pur.variant_id);
    }
    run('DELETE FROM purchases WHERE id=?', p.id);
    audit(u, 'حذف مشتريات', String(p.id)); return { ok: true };
  });
  route('GET', '/api/expenses', (b, u) => { ownerOnly(u); return q('SELECT * FROM expenses ORDER BY id DESC LIMIT 100'); });
  route('POST', '/api/expenses', (b, u) => {
    ownerOnly(u);
    if (!String(b.description || '').trim()) throw httpErr(400, 'وصف المصروف مطلوب');
    const shift = openShift();
    const r = run('INSERT INTO expenses(shift_id,description,amount_c,created_at) VALUES (?,?,?,?)', shift ? shift.id : null, b.description, toC(validMoney(b.amount, 'مبلغ المصروف', { allowZero: false })), now());
    audit(u, 'مصروف', b.description + ' ' + b.amount);
    return { id: Number(r.lastInsertRowid) };
  });
  route('GET', '/api/offers', () => q('SELECT * FROM offers'));
  route('POST', '/api/offers', (b, u) => {
    ownerOnly(u);
    const r = run('INSERT INTO offers(code,percent,min_total_c) VALUES (?,?,?)', String(b.code || '').trim(), validPercent(b.percent, 'نسبة العرض'), toC(validMoney(b.min_total, 'حد العرض')));
    audit(u, 'إضافة عرض', b.code); return { id: Number(r.lastInsertRowid) };
  });

  // ---- stocktake ----
  route('POST', '/api/stocktakes', (b, u) => {
    ownerOnly(u);
    const id = tx(() => {
      const r = run('INSERT INTO stocktakes(created_at) VALUES (?)', now());
      const newId = Number(r.lastInsertRowid);
      for (const v of q('SELECT * FROM variants')) run('INSERT INTO stocktake_lines(stocktake_id,variant_id,system_qty) VALUES (?,?,?)', newId, v.id, v.stock);
      return newId;
    });
    audit(u, 'بدء جرد', String(id));
    return stocktakeDetail(id);
  });
  function stocktakeDetail(id) {
    const st = one('SELECT * FROM stocktakes WHERE id=?', id); if (!st) throw httpErr(404, 'الجرد غير موجود');
    st.lines = q(`SELECT l.*,v.size,v.color,i.name item_name FROM stocktake_lines l JOIN variants v ON v.id=l.variant_id JOIN items i ON i.id=v.item_id WHERE l.stocktake_id=?`, id);
    return st;
  }
  route('GET', '/api/stocktakes/:id', (b, u, p) => { ownerOnly(u); return stocktakeDetail(p.id); });
  route('PUT', '/api/stocktakes/:id/lines', (b, u, p) => {
    ownerOnly(u);
    const st = one('SELECT * FROM stocktakes WHERE id=?', p.id); if (!st) throw httpErr(404, 'الجرد غير موجود');
    if (st.status !== 'open') throw httpErr(409, 'الجرد مطبق بالفعل');
    if (b.lines !== undefined && !Array.isArray(b.lines)) throw httpErr(400, 'سطور الجرد غير صالحة');
    // Validate every line (count and that it belongs to this stocktake)
    // before writing any of them, then save in one transaction.
    const lines = (b.lines || []).map((l) => {
      const counted = validStock(l && l.counted);
      if (!one('SELECT id FROM stocktake_lines WHERE stocktake_id=? AND variant_id=?', p.id, l.variant_id))
        throw httpErr(400, 'سطر جرد غير موجود في هذا الجرد');
      return { variant_id: l.variant_id, counted };
    });
    tx(() => {
      for (const l of lines) run('UPDATE stocktake_lines SET counted_qty=? WHERE stocktake_id=? AND variant_id=?', l.counted, p.id, l.variant_id);
    });
    return stocktakeDetail(p.id);
  });
  route('POST', '/api/stocktakes/:id/apply', (b, u, p) => {
    ownerOnly(u);
    const st = stocktakeDetail(p.id);
    if (st.status !== 'open') throw httpErr(409, 'الجرد مطبق بالفعل');
    let diffLines = 0, net = 0;
    db.exec('BEGIN');
    try {
      for (const l of st.lines) if (l.counted_qty !== null && l.counted_qty !== undefined) {
        if (l.counted_qty !== l.system_qty) { diffLines++; net += l.counted_qty - l.system_qty; }
        run('UPDATE variants SET stock=? WHERE id=?', l.counted_qty, l.variant_id);
      }
      run("UPDATE stocktakes SET status='applied',applied_at=? WHERE id=?", now(), p.id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    audit(u, 'تطبيق جرد', `فروق ${diffLines} صافي ${net}`);
    return { diff_lines: diffLines, net_diff: net };
  });

  // ---- reports / audit / backup ----
  route('GET', '/api/reports', (b, u, p, query) => {
    ownerOnly(u);
    const from = query.get('from') || new Date().toISOString().slice(0, 10);
    const to = query.get('to') || from;
    const o = one(`SELECT COUNT(*) invoices, COALESCE(SUM(total_c),0) sales_c, COALESCE(SUM(profit_c),0) profit_c,
      COALESCE(SUM(CASE WHEN pay_method='cash' THEN total_c ELSE 0 END),0) cash_c,
      COALESCE(SUM(CASE WHEN pay_method='card' THEN total_c ELSE 0 END),0) card_c,
      COALESCE(SUM(CASE WHEN pay_method='credit' THEN total_c ELSE 0 END),0) credit_c,
      COALESCE(SUM(discount_c),0) discount_c
      FROM orders WHERE status='completed' AND substr(created_at,1,10) BETWEEN ? AND ?`, from, to);
    const pieces = one(`SELECT COALESCE(SUM(oi.qty),0) n FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.status='completed' AND substr(o.created_at,1,10) BETWEEN ? AND ?`, from, to).n;
    const expenses = one('SELECT COALESCE(SUM(amount_c),0) s FROM expenses WHERE substr(created_at,1,10) BETWEEN ? AND ?', from, to).s;
    const purchases = one('SELECT COALESCE(SUM(amount_c),0) s FROM purchases WHERE substr(created_at,1,10) BETWEEN ? AND ?', from, to).s;
    const debt = one(`SELECT COALESCE(SUM(${debtExpr('c.id')}),0) d FROM customers c`).d;
    const low = q(`SELECT v.*,i.name item_name FROM variants v JOIN items i ON i.id=v.item_id WHERE v.stock<=? ORDER BY v.stock`, Number(setting('low_stock') || 3));
    return { from, to, ...o, pieces, expenses_c: expenses, purchases_c: purchases, net_profit_c: o.profit_c - expenses, debt_c: debt, low_stock: low };
  });
  route('GET', '/api/audit', (b, u) => { ownerOnly(u); return q('SELECT * FROM audit ORDER BY id DESC LIMIT 300'); });
  route('GET', '/api/backup', (b, u) => { ownerOnly(u); audit(u, 'تصدير نسخة احتياطية'); return exportData(); });
  route('POST', '/api/restore', (b, u) => { ownerOnly(u); importData(b); sessions.clear(); return { ok: true, relogin: true }; });

  function ownerOnly(u) { if (u.role !== 'owner') throw httpErr(403, 'الصلاحية دي لصاحب المحل بس'); }
  function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }

  const uiDir = path.join(__dirname, 'ui');
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (status, body, type = 'application/json; charset=utf-8') => { res.writeHead(status, { 'Content-Type': type }); res.end(type.startsWith('application/json') ? JSON.stringify(body) : body); };
    try {
      if (!url.pathname.startsWith('/api/')) {
        const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const fp = path.join(uiDir, path.basename(file));
        if (fs.existsSync(fp)) return send(200, fs.readFileSync(fp), file.endsWith('.js') ? 'text/javascript; charset=utf-8' : file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8');
        return send(404, 'not found', 'text/plain');
      }
      let body = {};
      if (req.method !== 'GET') {
        const chunks = []; let size = 0;
        for await (const c of req) { size += c.length; if (size > 25 * 1024 * 1024) throw httpErr(413, 'الطلب كبير'); chunks.push(c); }
        if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      }
      const parts = url.pathname.split('/').filter(Boolean);
      for (const r of routes) {
        if (r.method !== req.method || r.parts.length !== parts.length) continue;
        const params = {}; let ok = true;
        r.parts.forEach((seg, i) => { if (seg.startsWith(':')) params[seg.slice(1)] = parts[i]; else if (seg !== parts[i]) ok = false; });
        if (!ok) continue;
        if (!r.opts.public && !isActivated()) throw httpErr(403, 'البرنامج غير مفعّل');
        let user = null;
        if (!r.opts.public && !['/api/setup', '/api/login'].includes(url.pathname)) {
          user = sessions.get(req.headers['x-token'] || '');
          if (!user) throw httpErr(401, 'سجل الدخول الأول');
        }
        const result = await r.fn(body, user, params, url.searchParams);
        if (req.method !== 'GET') dailyBackup();
        return send(200, result);
      }
      return send(404, { error: 'غير موجود' });
    } catch (e) {
      return send(e.status || 500, { error: e.message || 'خطأ' });
    }
  });
  dailyBackup();
  setInterval(dailyBackup, 6 * 60 * 60 * 1000).unref();
  return { server, db };
}

if (require.main === module) {
  const dataDir = process.env.HAWRS_DATA_DIR || path.join(__dirname, '..', 'data');
  const port = Number(process.env.HAWRS_PORT || 3737);
  const { server } = createServer(dataDir);
  server.listen(port, '0.0.0.0', () => console.log('حورص شغال على http://localhost:' + port + ' (ومن موبايل على نفس الواي فاي: http://<IP-الجهاز>:' + port + ')'));
}
module.exports = { createServer };
