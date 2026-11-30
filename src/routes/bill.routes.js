// MenuVia — GST bills (Phase 1, feature 1)
// Purely additive: reads orders/order_items, writes only its own 3 tables.
// Existing order totals, payments and flows are never modified.
const router = require('express').Router();
const crypto = require('crypto');
const { query, queryOne, transaction } = require('../config/db');
const { authenticate, isAdmin, isStaff } = require('../middleware/auth');
const { AppError } = require('../middleware/errorHandler');

/* ── Tables are created on first use (idempotent) ─────────────────────────── */
let ready = null;
function ensureTables() {
  if (!ready) {
    ready = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS restaurant_billing_settings (
        restaurant_id CHAR(36) NOT NULL PRIMARY KEY,
        gst_enabled TINYINT(1) NOT NULL DEFAULT 0, gstin VARCHAR(15) NULL, legal_name VARCHAR(150) NULL,
        gst_rate DECIMAL(5,2) NOT NULL DEFAULT 5.00,
        tax_mode ENUM('inclusive','exclusive') NOT NULL DEFAULT 'inclusive',
        bill_prefix VARCHAR(10) NOT NULL DEFAULT 'INV', bill_address VARCHAR(300) NULL, footer_note VARCHAR(200) NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)`);
      await query(`CREATE TABLE IF NOT EXISTS bill_counters (
        restaurant_id CHAR(36) NOT NULL PRIMARY KEY, last_no INT UNSIGNED NOT NULL DEFAULT 0)`);
      await query(`CREATE TABLE IF NOT EXISTS bills (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY, restaurant_id CHAR(36) NOT NULL, order_id CHAR(36) NOT NULL,
        bill_no INT UNSIGNED NOT NULL, bill_number VARCHAR(30) NOT NULL, share_token CHAR(32) NOT NULL,
        gst_applied TINYINT(1) NOT NULL DEFAULT 0, tax_mode VARCHAR(10) NULL, gst_rate DECIMAL(5,2) NOT NULL DEFAULT 0,
        subtotal DECIMAL(10,2) NOT NULL, discount DECIMAL(10,2) NOT NULL DEFAULT 0, taxable_value DECIMAL(10,2) NOT NULL,
        cgst DECIMAL(10,2) NOT NULL DEFAULT 0, sgst DECIMAL(10,2) NOT NULL DEFAULT 0, grand_total DECIMAL(10,2) NOT NULL,
        snapshot JSON NOT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_bill_order (order_id), UNIQUE KEY uq_bill_number (restaurant_id, bill_no),
        UNIQUE KEY uq_bill_token (share_token), KEY idx_bills_rest_date (restaurant_id, created_at))`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
const withTables = (fn) => async (req, res, next) => {
  try { await ensureTables(); await fn(req, res, next); } catch (e) { next(e); }
};

/* ── Money helpers (integer paise → no floating-point drift) ──────────────── */
const toPaise = (v) => Math.round(Number(v || 0) * 100);
const rs = (p) => Number((p / 100).toFixed(2));

function computeTotals({ itemsPaise, discountPaise, settings }) {
  const afterDiscount = Math.max(0, itemsPaise - discountPaise);
  const gst = !!settings.gst_enabled && Number(settings.gst_rate) > 0;
  if (!gst) return { gstApplied: false, taxable: afterDiscount, cgst: 0, sgst: 0, grand: afterDiscount };

  const rate = Number(settings.gst_rate) / 100;
  if (settings.tax_mode === 'exclusive') {
    const tax  = Math.round(afterDiscount * rate);
    const cgst = Math.floor(tax / 2);
    return { gstApplied: true, taxable: afterDiscount, cgst, sgst: tax - cgst, grand: afterDiscount + tax };
  }
  // inclusive: the amount the customer already pays contains the tax
  const taxable = Math.round(afterDiscount / (1 + rate));
  const tax     = afterDiscount - taxable;
  const cgst    = Math.floor(tax / 2);
  return { gstApplied: true, taxable, cgst, sgst: tax - cgst, grand: afterDiscount };
}

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const DEFAULTS = { gst_enabled: 0, gstin: null, legal_name: null, gst_rate: 5, tax_mode: 'inclusive',
                   bill_prefix: 'INV', bill_address: null, footer_note: 'Thank you! Visit again.' };

async function getSettings(restaurantId) {
  const row = await queryOne('SELECT * FROM restaurant_billing_settings WHERE restaurant_id = ?', [restaurantId]);
  return row ? row : { restaurant_id: restaurantId, ...DEFAULTS };
}

/* ── Settings ──────────────────────────────────────────────────────────────── */
router.get('/settings', authenticate, isStaff, withTables(async (req, res) => {
  res.json({ success: true, data: await getSettings(req.restaurantId) });
}));

router.put('/settings', authenticate, isAdmin, withTables(async (req, res) => {
  const b = req.body || {};
  const enabled = b.gst_enabled ? 1 : 0;
  const gstin = (b.gstin || '').toString().trim().toUpperCase() || null;
  const rate  = Number(b.gst_rate);
  const mode  = b.tax_mode === 'exclusive' ? 'exclusive' : 'inclusive';
  const prefix = ((b.bill_prefix || 'INV').toString().trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'INV').slice(0, 10);

  if (enabled) {
    if (!Number.isFinite(rate) || rate < 0 || rate > 28) throw new AppError('GST rate must be between 0 and 28', 400);
    if (gstin && !GSTIN_RE.test(gstin)) throw new AppError('That GSTIN does not look valid (15 characters, e.g. 36ABCDE1234F1Z5)', 400);
  }
  await query(
    `INSERT INTO restaurant_billing_settings
       (restaurant_id, gst_enabled, gstin, legal_name, gst_rate, tax_mode, bill_prefix, bill_address, footer_note)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE gst_enabled=VALUES(gst_enabled), gstin=VALUES(gstin), legal_name=VALUES(legal_name),
       gst_rate=VALUES(gst_rate), tax_mode=VALUES(tax_mode), bill_prefix=VALUES(bill_prefix),
       bill_address=VALUES(bill_address), footer_note=VALUES(footer_note)`,
    [req.restaurantId, enabled, gstin, (b.legal_name || '').toString().trim().slice(0, 150) || null,
     Number.isFinite(rate) ? rate : 5, mode, prefix,
     (b.bill_address || '').toString().trim().slice(0, 300) || null,
     (b.footer_note || '').toString().trim().slice(0, 200) || null]
  );
  res.json({ success: true, message: 'Billing settings saved', data: await getSettings(req.restaurantId) });
}));

/* ── Public bill (customer link from WhatsApp) — no login, unguessable token ─ */
router.get('/public/:token', withTables(async (req, res) => {
  if (!/^[a-f0-9]{32}$/.test(req.params.token)) throw new AppError('Bill not found', 404);
  const bill = await queryOne('SELECT * FROM bills WHERE share_token = ?', [req.params.token]);
  if (!bill) throw new AppError('Bill not found', 404);
  res.json({ success: true, data: shape(bill) });
}));

/* ── Create (or fetch) the bill for an order ───────────────────────────────── */
router.post('/order/:orderId', authenticate, isStaff, withTables(async (req, res) => {
  const existing = await queryOne('SELECT * FROM bills WHERE order_id = ? AND restaurant_id = ?',
    [req.params.orderId, req.restaurantId]);
  if (existing) return res.json({ success: true, data: shape(existing), existing: true });

  const order = await queryOne(
    `SELECT o.*, t.table_number FROM orders o LEFT JOIN tables_info t ON t.id = o.table_id
     WHERE o.id = ? AND o.restaurant_id = ?`, [req.params.orderId, req.restaurantId]);
  if (!order) throw new AppError('Order not found', 404);
  if (order.status === 'cancelled') throw new AppError('A cancelled order cannot be billed', 400);

  const items = await query(
    'SELECT item_name_snapshot AS name, quantity, unit_price FROM order_items WHERE order_id = ? ORDER BY id', [order.id]);
  const restaurant = await queryOne('SELECT name, address, city, state, phone FROM restaurants WHERE id = ?', [req.restaurantId]);
  const settings   = await getSettings(req.restaurantId);

  const itemsPaise    = items.reduce((s, i) => s + toPaise(i.unit_price) * i.quantity, 0);
  // order.discount_amount is what the customer was really charged less → keep the bill consistent with it
  const discountPaise = Math.max(0, itemsPaise - toPaise(order.final_amount));
  const t = computeTotals({ itemsPaise, discountPaise, settings });

  const snapshot = {
    restaurant: {
      name: settings.legal_name || restaurant?.name,
      trade_name: restaurant?.name,
      address: settings.bill_address || [restaurant?.address, restaurant?.city, restaurant?.state].filter(Boolean).join(', ') || null,
      phone: restaurant?.phone || null,
      gstin: t.gstApplied ? (settings.gstin || null) : null,
    },
    customer: { name: order.customer_name, phone: order.customer_phone || null },
    table: order.table_number || null,
    order_ref: order.id.slice(0, 8).toUpperCase(),
    order_time: order.created_at,
    payment: { method: order.payment_method, status: order.payment_status },
    items: items.map((i) => ({ name: i.name, qty: i.quantity, rate: Number(i.unit_price),
                               amount: rs(toPaise(i.unit_price) * i.quantity) })),
    footer: settings.footer_note || null,
  };

  const bill = await transaction(async (conn) => {
    // Gap-free, per-restaurant sequence. LAST_INSERT_ID(expr) makes the increment atomic.
    await conn.execute(
      `INSERT INTO bill_counters (restaurant_id, last_no) VALUES (?, 1)
       ON DUPLICATE KEY UPDATE last_no = LAST_INSERT_ID(last_no + 1)`, [req.restaurantId]);
    const [[{ n }]] = await conn.query(
      'SELECT IF(LAST_INSERT_ID() = 0, 1, LAST_INSERT_ID()) AS n');
    // first-ever insert doesn't set LAST_INSERT_ID → read the row to be certain
    const [[c]] = await conn.query('SELECT last_no FROM bill_counters WHERE restaurant_id = ?', [req.restaurantId]);
    const no = c.last_no || n;
    const number = `${settings.bill_prefix || 'INV'}-${String(no).padStart(5, '0')}`;
    const token = crypto.randomBytes(16).toString('hex');
    await conn.execute(
      `INSERT INTO bills (restaurant_id, order_id, bill_no, bill_number, share_token, gst_applied, tax_mode, gst_rate,
         subtotal, discount, taxable_value, cgst, sgst, grand_total, snapshot)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [req.restaurantId, order.id, no, number, token, t.gstApplied ? 1 : 0,
       t.gstApplied ? settings.tax_mode : null, t.gstApplied ? Number(settings.gst_rate) : 0,
       rs(itemsPaise), rs(discountPaise), rs(t.taxable), rs(t.cgst), rs(t.sgst), rs(t.grand),
       JSON.stringify(snapshot)]);
    const [[row]] = await conn.query('SELECT * FROM bills WHERE order_id = ?', [order.id]);
    return row;
  }).catch(async (err) => {
    // two staff tapped "Bill" at once → the unique key stopped the duplicate; return the winner
    if (err.code === 'ER_DUP_ENTRY') {
      const row = await queryOne('SELECT * FROM bills WHERE order_id = ?', [order.id]);
      if (row) return row;
    }
    throw err;
  });

  res.status(201).json({ success: true, data: shape(bill) });
}));

/* ── List / fetch ──────────────────────────────────────────────────────────── */
router.get('/', authenticate, isStaff, withTables(async (req, res) => {
  const { from, to, page = 1, limit = 30 } = req.query;
  const lim = Math.min(100, Math.max(1, parseInt(limit) || 30));
  const off = (Math.max(1, parseInt(page) || 1) - 1) * lim;
  let where = 'restaurant_id = ?'; const p = [req.restaurantId];
  if (/^\d{4}-\d{2}-\d{2}$/.test(from || '')) { where += ' AND created_at >= ?'; p.push(`${from} 00:00:00`); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(to || ''))   { where += ' AND created_at < DATE_ADD(?, INTERVAL 1 DAY)'; p.push(to); }
  const rows = await query(`SELECT * FROM bills WHERE ${where} ORDER BY id DESC LIMIT ${lim} OFFSET ${off}`, p);
  const sum = await queryOne(
    `SELECT COUNT(*) AS bills, COALESCE(SUM(grand_total),0) AS total, COALESCE(SUM(cgst+sgst),0) AS tax FROM bills WHERE ${where}`, p);
  res.json({ success: true, data: rows.map(shape), summary: sum });
}));

router.get('/:id', authenticate, isStaff, withTables(async (req, res) => {
  if (!/^\d+$/.test(req.params.id)) throw new AppError('Bill not found', 404);
  const bill = await queryOne('SELECT * FROM bills WHERE id = ? AND restaurant_id = ?', [req.params.id, req.restaurantId]);
  if (!bill) throw new AppError('Bill not found', 404);
  res.json({ success: true, data: shape(bill) });
}));

function shape(b) {
  const snap = typeof b.snapshot === 'string' ? JSON.parse(b.snapshot) : b.snapshot;
  return {
    id: b.id, order_id: b.order_id, bill_number: b.bill_number, share_token: b.share_token,
    gst_applied: !!b.gst_applied, tax_mode: b.tax_mode, gst_rate: Number(b.gst_rate),
    subtotal: Number(b.subtotal), discount: Number(b.discount), taxable_value: Number(b.taxable_value),
    cgst: Number(b.cgst), sgst: Number(b.sgst), grand_total: Number(b.grand_total),
    created_at: b.created_at, ...snap,
  };
}

module.exports = router;
module.exports._computeTotals = computeTotals;