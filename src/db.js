'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS activation (id INTEGER PRIMARY KEY CHECK(id=1), machine_id TEXT, code TEXT, activated_at TEXT);
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','cashier')), pin_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, photo TEXT, purchase_c INTEGER NOT NULL DEFAULT 0, sale_c INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS variants (id INTEGER PRIMARY KEY AUTOINCREMENT, item_id INTEGER NOT NULL REFERENCES items(id), size TEXT NOT NULL, color TEXT NOT NULL, stock INTEGER NOT NULL DEFAULT 0, barcode TEXT UNIQUE NOT NULL);
CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, phone TEXT UNIQUE, address TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS shifts (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, opened_at TEXT NOT NULL, closed_at TEXT, float_c INTEGER NOT NULL DEFAULT 0, expected_c INTEGER, counted_c INTEGER, diff_c INTEGER);
CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice TEXT UNIQUE NOT NULL, shift_id INTEGER, user_id INTEGER, customer_id INTEGER, customer_name TEXT, customer_phone TEXT,
  subtotal_c INTEGER NOT NULL, discount_c INTEGER NOT NULL DEFAULT 0, coupon_code TEXT, tax_c INTEGER NOT NULL DEFAULT 0, total_c INTEGER NOT NULL, cogs_c INTEGER NOT NULL, profit_c INTEGER NOT NULL,
  pay_method TEXT NOT NULL CHECK(pay_method IN ('cash','card','credit')), paid_c INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'completed' CHECK(status IN ('completed','returned','exchanged')),
  return_shift_id INTEGER, returned_at TEXT, refund_method TEXT, refund_amount_c INTEGER, paid_before_return_c INTEGER, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS order_items (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id), variant_id INTEGER, item_name TEXT, size TEXT, color TEXT, qty INTEGER NOT NULL, price_c INTEGER NOT NULL, purchase_c INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS customer_payments (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL, shift_id INTEGER, amount_c INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, phone TEXT);
CREATE TABLE IF NOT EXISTS purchases (id INTEGER PRIMARY KEY AUTOINCREMENT, supplier_id INTEGER, description TEXT, amount_c INTEGER NOT NULL, variant_id INTEGER, qty INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS expenses (id INTEGER PRIMARY KEY AUTOINCREMENT, shift_id INTEGER, description TEXT NOT NULL, amount_c INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS offers (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE NOT NULL, percent INTEGER NOT NULL, min_total_c INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS stocktakes (id INTEGER PRIMARY KEY AUTOINCREMENT, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, applied_at TEXT);
CREATE TABLE IF NOT EXISTS stocktake_lines (id INTEGER PRIMARY KEY AUTOINCREMENT, stocktake_id INTEGER NOT NULL, variant_id INTEGER NOT NULL, system_qty INTEGER NOT NULL, counted_qty INTEGER);
CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, user_name TEXT, action TEXT NOT NULL, details TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT OR IGNORE INTO counters(key,value) VALUES ('invoice',1000),('barcode',6221999000);
INSERT OR IGNORE INTO settings(key,value) VALUES ('store_name','حورص'),('store_phone',''),('tax_percent','0'),('low_stock','3');
`;

function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'hawrs.db'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  db.exec(SCHEMA);
  // Migrate databases created before refund tracking existed.
  const orderCols = db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  if (!orderCols.includes('refund_method')) db.exec('ALTER TABLE orders ADD COLUMN refund_method TEXT');
  if (!orderCols.includes('refund_amount_c')) db.exec('ALTER TABLE orders ADD COLUMN refund_amount_c INTEGER');
  if (!orderCols.includes('paid_before_return_c')) db.exec('ALTER TABLE orders ADD COLUMN paid_before_return_c INTEGER');
  return db;
}
module.exports = { openDb };
