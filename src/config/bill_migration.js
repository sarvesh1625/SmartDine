// Run from the backend folder:  node src/config/bill_migration.js
// Creates the 3 GST-billing tables. Additive and safe to run more than once.
require('dotenv').config();
const { connectDB, query } = require('./db');

const STATEMENTS = [
`CREATE TABLE IF NOT EXISTS restaurant_billing_settings (
  restaurant_id  CHAR(36)      NOT NULL PRIMARY KEY,
  gst_enabled    TINYINT(1)    NOT NULL DEFAULT 0,
  gstin          VARCHAR(15)   NULL,
  legal_name     VARCHAR(150)  NULL,
  gst_rate       DECIMAL(5,2)  NOT NULL DEFAULT 5.00,
  tax_mode       ENUM('inclusive','exclusive') NOT NULL DEFAULT 'inclusive',
  bill_prefix    VARCHAR(10)   NOT NULL DEFAULT 'INV',
  bill_address   VARCHAR(300)  NULL,
  footer_note    VARCHAR(200)  NULL,
  updated_at     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
)`,
`CREATE TABLE IF NOT EXISTS bill_counters (
  restaurant_id  CHAR(36)      NOT NULL PRIMARY KEY,
  last_no        INT UNSIGNED  NOT NULL DEFAULT 0
)`,
`CREATE TABLE IF NOT EXISTS bills (
  id             INT UNSIGNED  AUTO_INCREMENT PRIMARY KEY,
  restaurant_id  CHAR(36)      NOT NULL,
  order_id       CHAR(36)      NOT NULL,
  bill_no        INT UNSIGNED  NOT NULL,
  bill_number    VARCHAR(30)   NOT NULL,
  share_token    CHAR(32)      NOT NULL,
  gst_applied    TINYINT(1)    NOT NULL DEFAULT 0,
  tax_mode       VARCHAR(10)   NULL,
  gst_rate       DECIMAL(5,2)  NOT NULL DEFAULT 0,
  subtotal       DECIMAL(10,2) NOT NULL,
  discount       DECIMAL(10,2) NOT NULL DEFAULT 0,
  taxable_value  DECIMAL(10,2) NOT NULL,
  cgst           DECIMAL(10,2) NOT NULL DEFAULT 0,
  sgst           DECIMAL(10,2) NOT NULL DEFAULT 0,
  grand_total    DECIMAL(10,2) NOT NULL,
  snapshot       JSON          NOT NULL,
  created_at     DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_bill_order  (order_id),
  UNIQUE KEY uq_bill_number (restaurant_id, bill_no),
  UNIQUE KEY uq_bill_token  (share_token),
  KEY idx_bills_rest_date   (restaurant_id, created_at)
)`,
];

(async () => {
  try {
    await connectDB();
    for (const sql of STATEMENTS) await query(sql);
    const t = await query("SHOW TABLES WHERE Tables_in_" + (process.env.DB_NAME || 'menucloud') + " IN ('bills','bill_counters','restaurant_billing_settings')");
    console.log('✅ Done. Billing tables present:', t.map((r) => Object.values(r)[0]).join(', '));
    process.exit(0);
  } catch (e) {
    console.error('❌ Failed:', e.message);
    process.exit(1);
  }
})();