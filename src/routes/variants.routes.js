// MenuVia — item sizes / portions (Half, Full, Small, Large …)
// Additive: own table; the item's normal price stays as the fallback. Nothing existing is altered.
//   GET /api/v1/menu-variants/public/:slug   (public)  → { [menuItemId]: [{id,label,price}] }
//   GET /api/v1/menu-variants/admin          (admin)   → same, for the logged-in restaurant
//   PUT /api/v1/menu-variants/:itemId        (admin)   body { variants:[{id?,label,price}] }  (empty list = no sizes)
const router = require('express').Router();
const { query, queryOne, transaction } = require('../config/db');
const { authenticate, isAdmin } = require('../middleware/auth');
const { AppError } = require('../middleware/errorHandler');

let ready = null;
function ensureVariantTable() {
  if (!ready) {
    ready = query(`CREATE TABLE IF NOT EXISTS menu_item_variants (
      id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      restaurant_id CHAR(36) NOT NULL,
      menu_item_id INT UNSIGNED NOT NULL,
      label VARCHAR(40) NOT NULL,
      price DECIMAL(10,2) NOT NULL,
      sort_order INT NOT NULL DEFAULT 0,
      is_available TINYINT(1) NOT NULL DEFAULT 1,
      KEY idx_var_item (menu_item_id), KEY idx_var_rest (restaurant_id))`
    ).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

const group = (rows) => rows.reduce((m, r) => {
  (m[r.menu_item_id] = m[r.menu_item_id] || []).push({ id: r.id, label: r.label, price: Number(r.price), is_available: !!r.is_available });
  return m;
}, {});

router.get('/public/:slug', async (req, res) => {
  try {
    await ensureVariantTable();
    const r = await queryOne('SELECT id FROM restaurants WHERE slug = ?', [req.params.slug]);
    if (!r) return res.json({ success: true, data: {} });
    const rows = await query(
      'SELECT id, menu_item_id, label, price, is_available FROM menu_item_variants WHERE restaurant_id = ? AND is_available = 1 ORDER BY menu_item_id, sort_order, id', [r.id]);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data: group(rows) });
  } catch (e) { res.json({ success: true, data: {} }); }   // never break the menu
});

router.get('/admin', authenticate, isAdmin, async (req, res, next) => {
  try {
    await ensureVariantTable();
    const rows = await query(
      'SELECT id, menu_item_id, label, price, is_available FROM menu_item_variants WHERE restaurant_id = ? ORDER BY menu_item_id, sort_order, id', [req.restaurantId]);
    res.json({ success: true, data: group(rows) });
  } catch (e) { next(e); }
});

router.put('/:itemId', authenticate, isAdmin, async (req, res, next) => {
  try {
    await ensureVariantTable();
    const itemId = Number(req.params.itemId);
    const item = await queryOne('SELECT id FROM menu_items WHERE id = ? AND restaurant_id = ?', [itemId, req.restaurantId]);
    if (!item) throw new AppError('Menu item not found', 404);

    const input = Array.isArray(req.body?.variants) ? req.body.variants : [];
    if (input.length > 6) throw new AppError('You can add up to 6 sizes per item', 400);
    const clean = input.map((v, i) => {
      const label = String(v.label || '').trim().slice(0, 40);
      const price = Number(v.price);
      if (!label) throw new AppError('Every size needs a name (e.g. Half, Full)', 400);
      if (!Number.isFinite(price) || price <= 0 || price > 100000) throw new AppError(`Enter a valid price for "${label}"`, 400);
      return { id: v.id ? Number(v.id) : null, label, price, sort_order: i };
    });
    if (new Set(clean.map((v) => v.label.toLowerCase())).size !== clean.length) throw new AppError('Size names must be different', 400);

    await transaction(async (conn) => {
      const [existing] = await conn.query('SELECT id FROM menu_item_variants WHERE menu_item_id = ? AND restaurant_id = ?', [itemId, req.restaurantId]);
      const have = new Set(existing.map((e) => e.id));
      const keep = new Set();
      for (const v of clean) {
        if (v.id && have.has(v.id)) {                       // edit in place → ids stay stable for carts
          await conn.execute('UPDATE menu_item_variants SET label=?, price=?, sort_order=?, is_available=1 WHERE id=?', [v.label, v.price, v.sort_order, v.id]);
          keep.add(v.id);
        } else {
          await conn.execute('INSERT INTO menu_item_variants (restaurant_id, menu_item_id, label, price, sort_order) VALUES (?,?,?,?,?)',
            [req.restaurantId, itemId, v.label, v.price, v.sort_order]);
        }
      }
      for (const id of have) if (!keep.has(id)) await conn.execute('DELETE FROM menu_item_variants WHERE id = ?', [id]);
    });
    const rows = await query('SELECT id, menu_item_id, label, price, is_available FROM menu_item_variants WHERE menu_item_id = ? ORDER BY sort_order, id', [itemId]);
    res.json({ success: true, message: 'Sizes saved', data: group(rows)[itemId] || [] });
  } catch (e) { next(e); }
});

module.exports = router;
module.exports.ensureVariantTable = ensureVariantTable;