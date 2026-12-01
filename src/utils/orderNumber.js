// Daily order numbers: 1, 2, 3 … per restaurant, restarting every day (India time).
// Stored in its own tables — the orders table is NOT altered. Numbering can never block an order.
const { query } = require('../config/db');

let ready = null;
function ensureOrderNumberTables() {
  if (!ready) {
    ready = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS order_counters (
        restaurant_id CHAR(36) NOT NULL, day DATE NOT NULL, last_no INT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (restaurant_id, day))`);
      await query(`CREATE TABLE IF NOT EXISTS order_numbers (
        order_id CHAR(36) NOT NULL PRIMARY KEY, restaurant_id CHAR(36) NOT NULL, day DATE NOT NULL,
        order_no INT UNSIGNED NOT NULL, KEY idx_on_rest_day (restaurant_id, day))`);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// "today" in India, regardless of the server's timezone
const istDay = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

/** Call inside the order transaction. Returns the number, or null if anything goes wrong. */
async function assignOrderNumber(conn, restaurantId, orderId) {
  try {
    const day = istDay();
    await conn.execute(
      `INSERT INTO order_counters (restaurant_id, day, last_no) VALUES (?, ?, 1)
       ON DUPLICATE KEY UPDATE last_no = last_no + 1`, [restaurantId, day]);
    const [[c]] = await conn.query('SELECT last_no FROM order_counters WHERE restaurant_id = ? AND day = ?', [restaurantId, day]);
    await conn.execute('INSERT INTO order_numbers (order_id, restaurant_id, day, order_no) VALUES (?,?,?,?)',
      [orderId, restaurantId, day, c.last_no]);
    return c.last_no;
  } catch (e) {
    console.error('[orderNumber] skipped:', e.message);
    return null;
  }
}

// SQL fragments so list/detail queries can show the number (LEFT JOIN → old orders just have none)
const NO_COL  = '';
const NO_JOIN = '';

// Adds order_no to each order WITHOUT a SQL join (a join can fail with "Illegal mix of collations"
// when the new table's collation differs from the orders table). Never throws.
async function attachOrderNos(orders) {
  try {
    const list = Array.isArray(orders) ? orders : [orders];
    const ids = list.filter(Boolean).map((o) => o.id);
    if (!ids.length) return orders;
    const rows = await query(
      `SELECT order_id, order_no FROM order_numbers WHERE order_id IN (${ids.map(() => '?').join(',')})`, ids);
    const map = new Map(rows.map((r) => [String(r.order_id), r.order_no]));
    for (const o of list) if (o) o.order_no = map.get(String(o.id)) ?? null;
  } catch (e) { console.error('[orderNumber] attach failed:', e.message); }
  return orders;
}

module.exports = { ensureOrderNumberTables, assignOrderNumber, NO_COL, NO_JOIN, attachOrderNos };