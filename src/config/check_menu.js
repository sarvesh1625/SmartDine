// Run from the backend folder:  node src/config/check_menu.js
// READ-ONLY: shows each restaurant, how many menu items/categories it has, and which restaurant each user belongs to.
require('dotenv').config();
const { connectDB, query } = require('./db');

(async () => {
  try {
    await connectDB();
    const cols = (await query(
      "SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'restaurants'"
    )).map((r) => r.c);
    const parent = cols.includes('parent_restaurant_id') ? 'r.parent_restaurant_id' : 'NULL';

    const rest = await query(
      `SELECT r.id, r.name, r.slug, ${parent} AS parent_id,
              (SELECT COUNT(*) FROM menu_items m WHERE m.restaurant_id = r.id) AS items,
              (SELECT COUNT(*) FROM categories c WHERE c.restaurant_id = r.id) AS cats
       FROM restaurants r ORDER BY r.name`);
    console.log('\n=== RESTAURANTS ===');
    console.table(rest);

    const users = await query(
      `SELECT u.email, u.role, u.restaurant_id, r.name AS restaurant
       FROM users u LEFT JOIN restaurants r ON r.id = u.restaurant_id
       WHERE u.role <> 'super_admin' ORDER BY u.email`);
    console.log('=== USERS → which restaurant they open ===');
    console.table(users);

    const arch = await query(
      "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'menu_items' AND column_name = 'is_archived'");
    if (arch[0].n > 0) {
      const a = await query('SELECT restaurant_id, SUM(is_archived = 1) AS archived, SUM(is_archived = 0) AS visible FROM menu_items GROUP BY restaurant_id');
      console.log('=== ARCHIVED vs VISIBLE items ===');
      console.table(a);
    }
    process.exit(0);
  } catch (e) {
    console.error('Failed:', e.message);
    process.exit(1);
  }
})();