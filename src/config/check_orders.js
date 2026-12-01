// Run from the backend folder:  node src/config/check_orders.js
// READ-ONLY. Shows the newest orders in the database and how many each restaurant has.
require('dotenv').config();
const { connectDB, query } = require('./db');

(async () => {
  try {
    await connectDB();
    const latest = await query(
      `SELECT o.id, r.name AS restaurant, r.slug, o.status, o.final_amount, o.customer_name, o.created_at
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
       ORDER BY o.created_at DESC LIMIT 10`);
    console.log('\n=== 10 NEWEST ORDERS (all restaurants) ===');
    console.table(latest.map((o) => ({ ...o, id: String(o.id).slice(0, 8) })));

    const per = await query(
      `SELECT r.name AS restaurant, r.slug, r.id AS restaurant_id, COUNT(o.id) AS orders, MAX(o.created_at) AS last_order
       FROM restaurants r LEFT JOIN orders o ON o.restaurant_id = r.id
       WHERE r.slug LIKE 'andhra-bhojanam%' GROUP BY r.id`);
    console.log('=== ANDHRA BHOJANAM (main + branch) ===');
    console.table(per);

    const tables = await query("SHOW TABLES LIKE 'order_numbers'");
    console.log('order_numbers table exists:', tables.length > 0);
    if (tables.length) {
      const n = await query('SELECT restaurant_id, day, MAX(order_no) AS last_no FROM order_numbers GROUP BY restaurant_id, day ORDER BY day DESC LIMIT 5');
      console.table(n);
    }
    process.exit(0);
  } catch (e) {
    console.error('Failed:', e.message);
    process.exit(1);
  }
})();