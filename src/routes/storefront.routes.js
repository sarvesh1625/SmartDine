// MenuVia — customer-facing storefront settings (logo is saved via the existing profile route).
//   GET  /api/v1/storefront/settings            (admin)  → { show_recommendations }
//   PUT  /api/v1/storefront/settings            (admin)
//   GET  /api/v1/storefront/recommendations/:slug (public) → top sellers if the owner enabled it
const router = require('express').Router();
const { query, queryOne } = require('../config/db');
const { authenticate, isAdmin } = require('../middleware/auth');

let ready = null;
function ensure() {
  if (!ready) {
    ready = query(`CREATE TABLE IF NOT EXISTS restaurant_storefront (
      restaurant_id CHAR(36) NOT NULL PRIMARY KEY,
      show_recommendations TINYINT(1) NOT NULL DEFAULT 0,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)`
    ).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

router.get('/settings', authenticate, isAdmin, async (req, res, next) => {
  try {
    await ensure();
    const row = await queryOne('SELECT show_recommendations FROM restaurant_storefront WHERE restaurant_id = ?', [req.restaurantId]);
    const r = await queryOne('SELECT name, slug, logo_url FROM restaurants WHERE id = ?', [req.restaurantId]);
    res.json({ success: true, data: { show_recommendations: !!row?.show_recommendations, logo_url: r?.logo_url || null, name: r?.name || '', slug: r?.slug || '' } });
  } catch (e) { next(e); }
});

// Saves the logo directly (the old profile route returned a 500 for a logo-only update).
router.put('/logo', authenticate, isAdmin, async (req, res, next) => {
  try {
    const url = String(req.body?.logo_url || '').trim();
    if (!/^https?:\/\//i.test(url) || url.length > 1000) {
      return res.status(400).json({ success: false, message: 'A valid image URL is required' });
    }
    const col = await queryOne(
      `SELECT COUNT(*) AS n FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'restaurants' AND column_name = 'logo_url'`);
    if (!col || !Number(col.n)) await query('ALTER TABLE restaurants ADD COLUMN logo_url VARCHAR(1000) NULL');
    await query('UPDATE restaurants SET logo_url = ? WHERE id = ?', [url, req.restaurantId]);
    res.json({ success: true, message: 'Logo saved', data: { logo_url: url } });
  } catch (e) { next(e); }
});

router.put('/settings', authenticate, isAdmin, async (req, res, next) => {
  try {
    await ensure();
    await query(
      `INSERT INTO restaurant_storefront (restaurant_id, show_recommendations) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE show_recommendations = VALUES(show_recommendations)`,
      [req.restaurantId, req.body?.show_recommendations ? 1 : 0]);
    res.json({ success: true, message: 'Saved' });
  } catch (e) { next(e); }
});

// Top sellers of the last 30 days (needs at least 1 sale; shows up to 6). Never errors the menu: returns enabled:false on any problem.
router.get('/recommendations/:slug', async (req, res) => {
  try {
    await ensure();
    const r = await queryOne('SELECT id FROM restaurants WHERE slug = ? AND is_active = 1', [req.params.slug]);
    if (!r) return res.json({ success: true, data: { enabled: false, items: [] } });
    const s = await queryOne('SELECT show_recommendations FROM restaurant_storefront WHERE restaurant_id = ?', [r.id]);
    if (!s?.show_recommendations) return res.json({ success: true, data: { enabled: false, items: [] } });

    // is_archived may not exist on older databases
    const col = await queryOne(
      `SELECT COUNT(*) AS n FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'menu_items' AND column_name = 'is_archived'`);
    const archived = col?.n > 0 ? ' AND m.is_archived = 0' : '';

    const items = await query(
      `SELECT m.id, m.name_en, m.description_en, m.price, m.discounted_price, m.image_url, m.is_veg,
              m.is_available, m.preparation_time_mins, SUM(oi.quantity) AS sold
       FROM order_items oi
       JOIN orders o     ON o.id = oi.order_id
       JOIN menu_items m ON m.id = oi.menu_item_id
       WHERE o.restaurant_id = ? AND o.status <> 'cancelled'
         AND o.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
         AND m.restaurant_id = ? AND m.is_available = 1${archived}
       GROUP BY m.id
       ORDER BY sold DESC, m.id ASC
       LIMIT 6`, [r.id, r.id]);
    res.json({ success: true, data: { enabled: true, items: items.map((i) => ({ ...i, sold: Number(i.sold) })) } });
  } catch (e) {
    res.json({ success: true, data: { enabled: false, items: [] } });
  }
});

module.exports = router;