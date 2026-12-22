const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/warehouse_db',
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const uuid = () => crypto.randomUUID();
const isoToday = () => {
  const d = new Date();
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
};

async function getCurrentDate(client = pool) {
  const result = await client.query("SELECT value FROM settings WHERE key='current_date'");
  return result.rows[0].value;
}

async function ensureSchema() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TABLE IF NOT EXISTS products (
        id VARCHAR(36) PRIMARY KEY,
        name VARCHAR(200) NOT NULL UNIQUE,
        quantity INTEGER NOT NULL CHECK(quantity >= 0)
      );
      CREATE TABLE IF NOT EXISTS orders (
        id VARCHAR(36) PRIMARY KEY,
        customer_name VARCHAR(250) NOT NULL,
        order_date DATE NOT NULL
      );
      CREATE TABLE IF NOT EXISTS order_items (
        id VARCHAR(36) PRIMARY KEY,
        order_id VARCHAR(36) NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        product_id VARCHAR(36) NOT NULL REFERENCES products(id),
        quantity INTEGER NOT NULL CHECK(quantity > 0)
      );
      CREATE TABLE IF NOT EXISTS settings (
        key VARCHAR(100) PRIMARY KEY,
        value VARCHAR(250) NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(order_date);
      CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);
      CREATE INDEX IF NOT EXISTS idx_items_product ON order_items(product_id);
    `);

    const productsCount = await client.query('SELECT COUNT(*)::int AS count FROM products');
    if (productsCount.rows[0].count === 0) {
      const initial = [
        ['p-001', 'Болт', 45],
        ['p-002', 'Гайка', 70],
        ['p-003', 'Шуруп', 25],
        ['p-004', 'Брус', 100],
        ['p-005', 'Штуцер', 60],
        ['p-006', 'Молоток', 30]
      ];
      for (const p of initial) {
        await client.query('INSERT INTO products(id,name,quantity) VALUES($1,$2,$3)', p);
      }
    }

    await client.query(
      "INSERT INTO settings(key,value) VALUES('current_date',$1) ON CONFLICT(key) DO NOTHING",
      [isoToday()]
    );

    const currentDate = await getCurrentDate(client);
    await client.query('DELETE FROM orders WHERE order_date < $1', [currentDate]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function loadOrders(client = pool) {
  const result = await client.query(`
    SELECT o.id, o.customer_name AS "customerName",
           to_char(o.order_date, 'YYYY-MM-DD') AS "orderDate",
           COALESCE(
             json_agg(
               json_build_object(
                 'id', i.id,
                 'productId', p.id,
                 'productName', p.name,
                 'quantity', i.quantity
               ) ORDER BY p.name
             ) FILTER (WHERE i.id IS NOT NULL),
             '[]'::json
           ) AS items
    FROM orders o
    LEFT JOIN order_items i ON i.order_id = o.id
    LEFT JOIN products p ON p.id = i.product_id
    GROUP BY o.id
    ORDER BY o.order_date, o.customer_name
  `);
  return result.rows;
}

async function loadInventory(client = pool) {
  const result = await client.query(`
    SELECT p.id, p.name, p.quantity,
      COALESCE(SUM(i.quantity),0)::int AS reserved,
      (p.quantity - COALESCE(SUM(i.quantity),0))::int AS available
    FROM products p
    LEFT JOIN order_items i ON i.product_id = p.id
    LEFT JOIN orders o ON o.id = i.order_id
    GROUP BY p.id
    ORDER BY p.name
  `);
  return result.rows;
}

async function state() {
  return {
    currentDate: await getCurrentDate(),
    orders: await loadOrders(),
    products: await loadInventory()
  };
}

function sendError(res, status, message) {
  return res.status(status).json({ error: message });
}

function isValidDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function validText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

app.get('/api/state', async (req, res, next) => {
  try { res.json(await state()); } catch (e) { next(e); }
});

app.post('/api/orders', async (req, res, next) => {
  const { customerName, orderDate } = req.body;
  if (!validText(customerName)) return sendError(res, 400, 'Укажите ФИО заказчика.');
  if (!isValidDate(orderDate)) return sendError(res, 400, 'Некорректная дата заказа.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await getCurrentDate(client);
    if (orderDate < current) {
      await client.query('ROLLBACK');
      return sendError(res, 400, 'Дата заказа не может быть меньше текущей даты.');
    }
    const id = uuid();
    await client.query(
      'INSERT INTO orders(id, customer_name, order_date) VALUES($1,$2,$3)',
      [id, customerName.trim(), orderDate]
    );
    await client.query('COMMIT');
    res.status(201).json({ id });
  } catch (e) {
    await client.query('ROLLBACK');
    next(e);
  } finally { client.release(); }
});

app.put('/api/orders/:id', async (req, res, next) => {
  const { customerName, orderDate } = req.body;
  if (!validText(customerName)) return sendError(res, 400, 'Укажите ФИО заказчика.');
  if (!isValidDate(orderDate)) return sendError(res, 400, 'Некорректная дата заказа.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await getCurrentDate(client);
    if (orderDate < current) {
      await client.query('ROLLBACK');
      return sendError(res, 400, 'Дата заказа не может быть меньше текущей даты.');
    }
    const result = await client.query(
      'UPDATE orders SET customer_name=$1, order_date=$2 WHERE id=$3 RETURNING id',
      [customerName.trim(), orderDate, req.params.id]
    );
    if (!result.rowCount) {
      await client.query('ROLLBACK');
      return sendError(res, 404, 'Заказ не найден.');
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK');
    next(e);
  } finally { client.release(); }
});

app.delete('/api/orders/:id', async (req, res, next) => {
  try {
    const result = await pool.query('DELETE FROM orders WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return sendError(res, 404, 'Заказ не найден.');
    res.json({ success: true });
  } catch (e) { next(e); }
});

app.post('/api/orders/:orderId/items', async (req, res, next) => {
  const { productId, quantity } = req.body;
  if (!Number.isInteger(quantity) || quantity <= 0) return sendError(res, 400, 'Количество должно быть положительным целым числом.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const order = await client.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [req.params.orderId]);
    if (!order.rowCount) {
      await client.query('ROLLBACK');
      return sendError(res, 404, 'Заказ не найден.');
    }
    const product = await client.query(`
      SELECT p.id, p.name, p.quantity,
        COALESCE((SELECT SUM(i.quantity) FROM order_items i
                  JOIN orders o ON o.id=i.order_id
                  WHERE i.product_id=p.id),0)::int AS reserved
      FROM products p WHERE p.id=$1 FOR UPDATE
    `, [productId]);
    if (!product.rowCount) {
      await client.query('ROLLBACK');
      return sendError(res, 404, 'Товар не найден.');
    }
    const p = product.rows[0];
    const available = p.quantity - p.reserved;
    if (quantity > available) {
      await client.query('ROLLBACK');
      return sendError(res, 409, `Недостаточно товара «${p.name}». Доступно: ${available}, запрошено: ${quantity}.`);
    }
    const id = uuid();
    await client.query(
      'INSERT INTO order_items(id,order_id,product_id,quantity) VALUES($1,$2,$3,$4)',
      [id, req.params.orderId, productId, quantity]
    );
    await client.query('COMMIT');
    res.status(201).json({ id });
  } catch (e) {
    await client.query('ROLLBACK');
    next(e);
  } finally { client.release(); }
});

app.put('/api/items/:id', async (req, res, next) => {
  const { productId, quantity } = req.body;
  if (!Number.isInteger(quantity) || quantity <= 0) return sendError(res, 400, 'Количество должно быть положительным целым числом.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const itemResult = await client.query('SELECT * FROM order_items WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!itemResult.rowCount) {
      await client.query('ROLLBACK');
      return sendError(res, 404, 'Позиция не найдена.');
    }
    const oldItem = itemResult.rows[0];
    const targetProductId = productId || oldItem.product_id;

    await client.query('SELECT id FROM products WHERE id=$1 FOR UPDATE', [targetProductId]);
    const pResult = await client.query(`
      SELECT p.id,p.name,p.quantity,
        COALESCE((SELECT SUM(i.quantity) FROM order_items i
          JOIN orders o ON o.id=i.order_id
          WHERE i.product_id=p.id AND i.id<>$2),0)::int AS reserved
      FROM products p WHERE p.id=$1
    `, [targetProductId, req.params.id]);
    if (!pResult.rowCount) {
      await client.query('ROLLBACK');
      return sendError(res, 404, 'Товар не найден.');
    }
    const p = pResult.rows[0];
    const available = p.quantity - p.reserved;
    if (quantity > available) {
      await client.query('ROLLBACK');
      return sendError(res, 409, `Недостаточно товара «${p.name}». Доступно: ${available}, запрошено: ${quantity}.`);
    }

    await client.query('UPDATE order_items SET product_id=$1, quantity=$2 WHERE id=$3',
      [targetProductId, quantity, req.params.id]);
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (e) {
    await client.query('ROLLBACK');
    next(e);
  } finally { client.release(); }
});

app.patch('/api/items/:id/move', async (req, res, next) => {
  const { targetOrderId } = req.body;
  if (!validText(targetOrderId)) return sendError(res, 400, 'Не указан целевой заказ.');
  try {
    const result = await pool.query(
      'UPDATE order_items SET order_id=$1 WHERE id=$2 RETURNING id',
      [targetOrderId, req.params.id]
    );
    if (!result.rowCount) return sendError(res, 404, 'Позиция не найдена.');
    res.json({ success: true });
  } catch (e) {
    if (e.code === '23503') return sendError(res, 404, 'Целевой заказ не найден.');
    next(e);
  }
});

app.delete('/api/items/:id', async (req, res, next) => {
  try {
    const result = await pool.query('DELETE FROM order_items WHERE id=$1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return sendError(res, 404, 'Позиция не найдена.');
    res.json({ success: true });
  } catch (e) { next(e); }
});

app.post('/api/advance-day', async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await getCurrentDate(client);
    const shipments = await client.query(`
      SELECT i.product_id, SUM(i.quantity)::int AS quantity
      FROM order_items i JOIN orders o ON o.id=i.order_id
      WHERE o.order_date=$1
      GROUP BY i.product_id
    `, [current]);

    for (const shipment of shipments.rows) {
      await client.query(
        'UPDATE products SET quantity=quantity-$1 WHERE id=$2',
        [shipment.quantity, shipment.product_id]
      );
    }
    const deleted = await client.query('DELETE FROM orders WHERE order_date=$1 RETURNING id', [current]);

    const nextDate = new Date(`${current}T00:00:00Z`);
    nextDate.setUTCDate(nextDate.getUTCDate() + 1);
    const next = nextDate.toISOString().slice(0, 10);

    await client.query("UPDATE settings SET value=$1 WHERE key='current_date'", [next]);

    const products = await client.query('SELECT id FROM products');
    const arrivals = [];
    for (const p of products.rows) {
      const amount = Math.floor(Math.random() * 16); // от 0 до 15 единиц
      if (amount > 0) {
        await client.query('UPDATE products SET quantity=quantity+$1 WHERE id=$2', [amount, p.id]);
        arrivals.push({ productId: p.id, quantity: amount });
      }
    }
    await client.query('COMMIT');
    res.json({ previousDate: current, currentDate: next, shippedOrders: deleted.rowCount, arrivals });
  } catch (e) {
    await client.query('ROLLBACK');
    next(e);
  } finally { client.release(); }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Внутренняя ошибка сервера.' });
});

ensureSchema()
  .then(() => app.listen(PORT, () => console.log(`Warehouse app: http://localhost:${PORT}`)))
  .catch(err => {
    console.error('Не удалось инициализировать БД:', err);
    process.exit(1);
  });