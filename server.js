'use strict';

require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const Database = require('better-sqlite3');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const RAZORPAY_KEY_ID = String(process.env.RAZORPAY_KEY_ID || '').trim();
const RAZORPAY_KEY_SECRET = String(process.env.RAZORPAY_KEY_SECRET || '').trim();
const RAZORPAY_WEBHOOK_SECRET = String(process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
const MAX_QTY = 10;

app.set('trust proxy', 1);
const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, 'gharomi.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    price_paise INTEGER NOT NULL,
    compare_at_price_paise INTEGER NOT NULL DEFAULT 0,
    image_url TEXT NOT NULL DEFAULT '',
    stock INTEGER NOT NULL DEFAULT -1,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_no TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    customer_name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT,
    address TEXT NOT NULL,
    landmark TEXT,
    city TEXT NOT NULL,
    state TEXT NOT NULL,
    pincode TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    unit_price_paise INTEGER NOT NULL,
    total_paise INTEGER NOT NULL,
    payment_method TEXT NOT NULL,
    payment_status TEXT NOT NULL,
    order_status TEXT NOT NULL,
    razorpay_order_id TEXT,
    razorpay_payment_id TEXT,
    upi_transaction_ref TEXT,
    tracking_number TEXT,
    admin_note TEXT,
    updated_at TEXT,
    items_json TEXT,
    stock_reserved INTEGER NOT NULL DEFAULT 0,
    stock_released INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS processed_webhook_events (
    event_id TEXT PRIMARY KEY,
    processed_at TEXT NOT NULL
  );
`);

// Migrate older GHAROMI order databases without losing existing orders.
const existingColumns = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
for (const [name, type] of [
  ['upi_transaction_ref', 'TEXT'], ['tracking_number', 'TEXT'], ['admin_note', 'TEXT'],
  ['updated_at', 'TEXT'], ['items_json', 'TEXT'], ['stock_reserved', 'INTEGER NOT NULL DEFAULT 0'],
  ['stock_released', 'INTEGER NOT NULL DEFAULT 0']
]) {
  if (!existingColumns.includes(name)) db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${type}`);
}
const oldRows = db.prepare("SELECT order_no, quantity, unit_price_paise FROM orders WHERE items_json IS NULL OR items_json = ''").all();
const updateOldItems = db.prepare('UPDATE orders SET items_json=? WHERE order_no=?');
for (const row of oldRows) {
  updateOldItems.run(JSON.stringify([{ productId: null, name: 'Turbo Flex 360', quantity: row.quantity, unitPricePaise: row.unit_price_paise }]), row.order_no);
}

const nowIso = () => new Date().toISOString();
const clean = (value, max = 200) => typeof value === 'string' ? value.trim().replace(/[<>]/g, '').slice(0, max) : '';
const moneyToPaise = value => Math.round(Number(value) * 100);
function makeOrderNo() { return `GH${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`.slice(0, 32); }
function safeEqual(a, b) {
  const aa = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function adminAuth(req, res, next) {
  const user = process.env.ADMIN_USER || '';
  const pass = process.env.ADMIN_PASSWORD || '';
  if (!user || !pass || pass.length < 16 || pass === 'REPLACE_WITH_A_LONG_RANDOM_PASSWORD') {
    return res.status(503).send('Admin access is not configured. Set ADMIN_USER and a unique ADMIN_PASSWORD of at least 16 characters in your hosting environment.');
  }
  if (IS_PRODUCTION && !req.secure) return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="GHAROMI private dashboard", charset="UTF-8"');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(401).send('Private GHAROMI dashboard. Sign in with your admin credentials.');
  }
  let decoded = '';
  try { decoded = Buffer.from(header.slice(6), 'base64').toString('utf8'); } catch {}
  const idx = decoded.indexOf(':');
  const sentUser = idx >= 0 ? decoded.slice(0, idx) : '';
  const sentPass = idx >= 0 ? decoded.slice(idx + 1) : '';
  if (!safeEqual(sentUser, user) || !safeEqual(sentPass, pass)) {
    res.setHeader('WWW-Authenticate', 'Basic realm="GHAROMI private dashboard", charset="UTF-8"');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(401).send('Invalid dashboard credentials.');
  }
  res.setHeader('Cache-Control', 'no-store');
  next();
}
function requireSameOriginJson(req, res) {
  if (!req.is('application/json')) { res.status(415).json({ error: 'JSON request required.' }); return false; }
  const fetchSite = req.get('sec-fetch-site');
  if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) { res.status(403).json({ error: 'Cross-site request blocked.' }); return false; }
  const origin = req.get('origin');
  if (origin) {
    try { if (new URL(origin).host !== req.get('host')) { res.status(403).json({ error: 'Cross-origin request blocked.' }); return false; } }
    catch { res.status(403).json({ error: 'Invalid request origin.' }); return false; }
  }
  return true;
}
function validImageUrl(value) {
  const v = clean(value, 1000);
  if (!v) return true;
  if (v.startsWith('/assets/') || v.startsWith('/uploads/')) return true;
  try { const u = new URL(v); return u.protocol === 'https:'; } catch { return false; }
}
function saveUploadedProductImage(upload) {
  if (!upload || typeof upload !== 'object') return null;
  const dataUrl = String(upload.dataUrl || '');
  const match = dataUrl.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new Error('Choose a JPG, PNG or WebP product image.');
  const mime = match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (!buffer.length || buffer.length > 5 * 1024 * 1024) throw new Error('Product image must be smaller than 5 MB.');
  const valid = (mime === 'jpeg' && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
    || (mime === 'png' && buffer.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])))
    || (mime === 'webp' && buffer.toString('ascii',0,4) === 'RIFF' && buffer.toString('ascii',8,12) === 'WEBP');
  if (!valid) throw new Error('The image file format could not be verified.');
  const ext = mime === 'jpeg' ? 'jpg' : mime;
  const fileName = `${crypto.randomUUID()}.${ext}`;
  const uploadDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.writeFileSync(path.join(uploadDir, fileName), buffer, { flag: 'wx' });
  return `/uploads/${fileName}`;
}
function normaliseProduct(body) {
  const name = clean(body.name, 120);
  const description = clean(body.description, 1200);
  const pricePaise = moneyToPaise(body.price);
  const compareAtPaise = body.compareAtPrice === '' || body.compareAtPrice == null ? 0 : moneyToPaise(body.compareAtPrice);
  const stock = body.stock === '' || body.stock == null ? -1 : Number(body.stock);
  const imageUrl = clean(body.imageUrl, 1000);
  if (name.length < 2) throw new Error('Product name must contain at least 2 characters.');
  if (!Number.isSafeInteger(pricePaise) || pricePaise < 100 || pricePaise > 100000000) throw new Error('Selling price must be at least ₹1 and no more than ₹10,00,000.');
  if (!Number.isSafeInteger(compareAtPaise) || compareAtPaise < 0 || compareAtPaise > 100000000) throw new Error('Compare-at price is invalid.');
  if (!Number.isInteger(stock) || stock < -1 || stock > 10000000) throw new Error('Stock must be -1 (untracked) or a whole number from 0 upwards.');
  if (!validImageUrl(imageUrl)) throw new Error('Image must be an https:// URL or a path beginning /assets/ or /uploads/.');
  return { name, description, price_paise: pricePaise, compare_at_price_paise: compareAtPaise, image_url: imageUrl, stock, is_active: body.isActive === false ? 0 : 1 };
}

// Seed the existing first product. Its price matches the saved GHAROMI source ZIP (₹189).
const productCount = db.prepare('SELECT COUNT(*) AS n FROM products').get().n;
if (!productCount) {
  const t = nowIso();
  db.prepare(`INSERT INTO products(name, description, price_paise, compare_at_price_paise, image_url, stock, is_active, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
      'Turbo Flex 360',
      'Flexible 6-inch chrome-finish kitchen faucet extender. Helps direct water around the sink for everyday rinsing and cleaning. Check tap-thread compatibility before ordering.',
      18900, 59900, '/assets/turbo-flex-360-01-water-flow.webp', -1, 1, t, t
    );
}

app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
// Razorpay webhooks require the exact raw request bytes for signature validation.
app.post('/api/razorpay/webhook', express.raw({ type: 'application/json', limit: '200kb' }), (req, res) => {
  if (!RAZORPAY_WEBHOOK_SECRET) return res.status(503).send('Webhook secret is not configured.');
  const signature = req.get('x-razorpay-signature') || '';
  const expected = crypto.createHmac('sha256', RAZORPAY_WEBHOOK_SECRET).update(req.body).digest('hex');
  if (!signature || !safeEqual(signature, expected)) return res.status(400).send('Invalid webhook signature.');
  let payload;
  try { payload = JSON.parse(req.body.toString('utf8')); } catch { return res.status(400).send('Invalid JSON.'); }
  const eventId = req.get('x-razorpay-event-id') || '';
  if (eventId && db.prepare('SELECT event_id FROM processed_webhook_events WHERE event_id=?').get(eventId)) return res.status(200).json({ ok: true, duplicate: true });
  try {
    if (payload.event === 'payment.captured' || payload.event === 'order.paid') {
      const payment = payload.payload?.payment?.entity;
      const order = payload.payload?.order?.entity;
      const razorpayOrderId = payment?.order_id || order?.id;
      if (razorpayOrderId) markRazorpayPaid(razorpayOrderId, payment?.id || null);
    } else if (payload.event === 'payment.failed') {
      const payment = payload.payload?.payment?.entity;
      if (payment?.order_id) markRazorpayFailed(payment.order_id);
    }
    if (eventId) db.prepare('INSERT OR IGNORE INTO processed_webhook_events(event_id,processed_at) VALUES(?,?)').run(eventId, nowIso());
    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error('Razorpay webhook processing failed:', error.message);
    return res.status(500).send('Webhook processing failed.');
  }
});
app.use(express.json({ limit: '8mb' }));
const orderLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 25, standardHeaders: 'draft-7', legacyHeaders: false });
const adminActionLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 150, standardHeaders: 'draft-7', legacyHeaders: false });

function getActiveProduct(productId) {
  return db.prepare('SELECT * FROM products WHERE id=? AND is_active=1').get(Number(productId));
}
function getRazorpayAuth() {
  if (!RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET) throw new Error('Razorpay is not configured yet. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET on the hosting server.');
  return 'Basic ' + Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64');
}
async function createRazorpayOrder(amountPaise, receipt, notes) {
  const response = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: { Authorization: getRazorpayAuth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt, notes, expire_by: Math.floor(Date.now() / 1000) + 7200 })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error?.description || 'Razorpay could not create the payment order.');
  return result;
}
async function fetchRazorpayPayment(paymentId) {
  const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: getRazorpayAuth(), Accept: 'application/json' }
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error?.description || 'Could not confirm payment status with Razorpay.');
  return result;
}
function reserveStockAndInsertOrder(record, items) {
  const tx = db.transaction(() => {
    for (const item of items) {
      const current = db.prepare('SELECT id,name,price_paise,stock,is_active FROM products WHERE id=?').get(item.productId);
      if (!current || !current.is_active) throw new Error(`${item.name} is no longer available. Refresh the store and try again.`);
      if (current.price_paise !== item.unitPricePaise) throw new Error(`The price of ${item.name} changed during checkout. Refresh your bag and try again.`);
      if (current.stock !== -1 && current.stock < item.quantity) throw new Error(`${item.name} has only ${current.stock} unit(s) available.`);
      item.stockTracked = current.stock !== -1;
    }
    for (const item of items) {
      if (item.stockTracked) {
        const update = db.prepare('UPDATE products SET stock=stock-?,updated_at=? WHERE id=? AND stock>=?').run(item.quantity, nowIso(), item.productId, item.quantity);
        if (!update.changes) throw new Error(`${item.name} is just out of stock. Please refresh your bag.`);
      }
    }
    record.items_json = JSON.stringify(items.map(({stock,...item})=>item));
    db.prepare(`INSERT INTO orders(
      order_no,created_at,customer_name,phone,email,address,landmark,city,state,pincode,quantity,
      unit_price_paise,total_paise,payment_method,payment_status,order_status,razorpay_order_id,
      razorpay_payment_id,updated_at,items_json,stock_reserved,stock_released
    ) VALUES(@order_no,@created_at,@customer_name,@phone,@email,@address,@landmark,@city,@state,@pincode,@quantity,
      @unit_price_paise,@total_paise,@payment_method,@payment_status,@order_status,@razorpay_order_id,
      NULL,@updated_at,@items_json,1,0)`).run(record);
  });
  tx();
}
function markRazorpayPaid(razorpayOrderId, paymentId) {
  const order = db.prepare('SELECT * FROM orders WHERE razorpay_order_id=?').get(razorpayOrderId);
  if (!order) return false;
  if (order.payment_status === 'PAID - VERIFIED') return true;
  const items = JSON.parse(order.items_json || '[]');
  const tx = db.transaction(() => {
    const nextStatus = order.stock_released ? 'PAID - STOCK CHECK REQUIRED' : 'PAID - READY TO PROCESS';
    db.prepare(`UPDATE orders SET payment_status='PAID - VERIFIED',order_status=?,
      razorpay_payment_id=COALESCE(?,razorpay_payment_id),updated_at=? WHERE razorpay_order_id=?`)
      .run(nextStatus, paymentId, nowIso(), razorpayOrderId);
  });
  tx();
  return true;
}
function markRazorpayFailed(razorpayOrderId) {
  const order = db.prepare('SELECT * FROM orders WHERE razorpay_order_id=?').get(razorpayOrderId);
  if (!order || order.payment_status === 'PAID - VERIFIED' || order.stock_released) return false;
  const items = JSON.parse(order.items_json || '[]');
  const tx = db.transaction(() => {
    for (const item of items) if (item.stockTracked) db.prepare('UPDATE products SET stock=stock+?,updated_at=? WHERE id=?').run(item.quantity, nowIso(), item.productId);
    db.prepare(`UPDATE orders SET payment_status='PAYMENT FAILED',order_status='PAYMENT FAILED',stock_released=1,updated_at=? WHERE razorpay_order_id=?`).run(nowIso(), razorpayOrderId);
  });
  tx();
  return true;
}

app.get('/api/store-config', (req, res) => res.json({
  brand: 'GHAROMI', currency: 'INR', paymentsEnabled: Boolean(RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET),
  razorpayKeyId: RAZORPAY_KEY_ID || null, supportWhatsappNumber: String(process.env.SUPPORT_WHATSAPP_NUMBER || '918287418822').replace(/\D/g, '')
}));
app.get('/api/products', (req, res) => {
  const rows = db.prepare(`SELECT id,name,description,price_paise,compare_at_price_paise,image_url,stock
    FROM products WHERE is_active=1 AND (stock=-1 OR stock>0) ORDER BY id DESC`).all();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ products: rows.map(p => ({ id:p.id, name:p.name, description:p.description, pricePaise:p.price_paise,
    compareAtPricePaise:p.compare_at_price_paise, imageUrl:p.image_url, stock:p.stock })) });
});

app.post('/api/checkout/create-order', orderLimiter, async (req, res) => {
  try {
    const body = req.body || {};
    const customer = {
      customer_name: clean(body.name,100), phone: clean(body.phone,20).replace(/[\s()-]/g,''),
      email: clean(body.email,160), address: clean(body.address,300), landmark: clean(body.landmark,160),
      city: clean(body.city,80), state: clean(body.state,80), pincode: clean(body.pincode,10)
    };
    if (!customer.customer_name || customer.customer_name.length < 2) return res.status(400).json({error:'Please enter your full name.'});
    if (!/^(?:\+91|91)?[6-9]\d{9}$/.test(customer.phone)) return res.status(400).json({error:'Please enter a valid Indian mobile number.'});
    if (!customer.address || !customer.city || !customer.state || !/^\d{6}$/.test(customer.pincode)) return res.status(400).json({error:'Please complete your address, city, state and 6-digit PIN code.'});
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 20) return res.status(400).json({error:'Your shopping bag is empty or contains too many products.'});
    const seen = new Set(); const items=[];
    for (const raw of body.items) {
      const productId=Number(raw.productId), quantity=Number(raw.quantity);
      if (!Number.isInteger(productId) || !Number.isInteger(quantity) || quantity<1 || quantity>MAX_QTY || seen.has(productId)) return res.status(400).json({error:'One of the product quantities is invalid.'});
      seen.add(productId);
      const product=getActiveProduct(productId);
      if (!product) return res.status(400).json({error:'A product in your bag is no longer available. Refresh the store and try again.'});
      if (product.stock !== -1 && product.stock < quantity) return res.status(409).json({error:`Only ${product.stock} unit(s) of ${product.name} are left.`});
      items.push({productId:product.id,name:product.name,quantity,unitPricePaise:product.price_paise,stockTracked:product.stock!==-1,stock:product.stock});
    }
    const totalPaise=items.reduce((sum,item)=>sum+item.unitPricePaise*item.quantity,0);
    if (!Number.isSafeInteger(totalPaise) || totalPaise < 100) return res.status(400).json({error:'Order total is invalid.'});
    const orderNo=makeOrderNo();
    const rzpOrder=await createRazorpayOrder(totalPaise,orderNo,{gharomi_order_no:orderNo,customer_phone:customer.phone});
    const quantity=items.reduce((sum,item)=>sum+item.quantity,0);
    const record={order_no:orderNo,created_at:nowIso(),...customer,quantity,unit_price_paise:items[0].unitPricePaise,
      total_paise:totalPaise,payment_method:'RAZORPAY',payment_status:'PAYMENT INITIATED',order_status:'AWAITING PAYMENT',
      razorpay_order_id:rzpOrder.id,updated_at:nowIso(),items_json:JSON.stringify(items.map(({stock,...item})=>item))};
    try { reserveStockAndInsertOrder(record,items); }
    catch (stockError) { return res.status(409).json({error:stockError.message}); }
    return res.json({success:true,orderNo,razorpayOrderId:rzpOrder.id,amountPaise:totalPaise,amount:totalPaise/100,
      currency:'INR',keyId:RAZORPAY_KEY_ID,brand:'GHAROMI',description:items.map(i=>`${i.name} x ${i.quantity}`).join(', ')});
  } catch (error) {
    console.error('Checkout order creation failed:',error.message);
    return res.status(500).json({error:error.message || 'Could not start checkout. Please try again.'});
  }
});

app.post('/api/payments/verify', orderLimiter, async (req,res) => {
  const orderNo=clean(req.body?.orderNo,40);
  const razorpayOrderId=clean(req.body?.razorpay_order_id,80);
  const paymentId=clean(req.body?.razorpay_payment_id,80);
  const signature=clean(req.body?.razorpay_signature,200);
  const order=db.prepare('SELECT * FROM orders WHERE order_no=?').get(orderNo);
  if (!order || order.payment_method!=='RAZORPAY' || order.razorpay_order_id!==razorpayOrderId) return res.status(404).json({error:'Payment order not found.'});
  if (!RAZORPAY_KEY_SECRET) return res.status(503).json({error:'Payment verification is not configured.'});
  const expected=crypto.createHmac('sha256',RAZORPAY_KEY_SECRET).update(`${razorpayOrderId}|${paymentId}`).digest('hex');
  if (!signature || !safeEqual(signature,expected)) return res.status(400).json({error:'Payment signature verification failed. Keep the order number and contact GHAROMI support.'});
  try {
    const payment = await fetchRazorpayPayment(paymentId);
    if (payment.order_id !== razorpayOrderId) return res.status(400).json({error:'This payment does not match the GHAROMI order.'});
    if (payment.status !== 'captured') return res.status(202).json({success:false,pending:true,orderNo,message:'Payment is not captured yet. Keep the order number; GHAROMI will update the order after Razorpay confirms capture.'});
    markRazorpayPaid(razorpayOrderId,paymentId);
    return res.json({success:true,orderNo,paymentStatus:'PAID - VERIFIED',message:'Payment verified successfully.'});
  } catch (error) {
    return res.status(502).json({error:error.message || 'Payment status could not be checked. The order will remain pending until webhook confirmation.'});
  }
});
app.post('/api/payments/failed', orderLimiter, (req,res) => {
  const orderNo=clean(req.body?.orderNo,40);
  const order=db.prepare('SELECT razorpay_order_id,payment_status FROM orders WHERE order_no=? AND payment_method=\'RAZORPAY\'').get(orderNo);
  if (!order) return res.status(404).json({error:'Order not found.'});
  if (order.payment_status !== 'PAID - VERIFIED') markRazorpayFailed(order.razorpay_order_id);
  return res.json({success:true});
});

// Legacy UPI orders remain readable/manageable for customers who ordered before Razorpay launch.
app.get('/api/store-config-legacy', (req,res) => res.json({upiId:process.env.UPI_ID||'hg2006@ptyes'}));
app.post('/api/orders', orderLimiter, (req,res) => res.status(410).json({error:'The store now uses secure Razorpay checkout. Please refresh the page and try again.'}));
app.post('/api/payments/upi-proof', orderLimiter, (req,res) => res.status(410).json({error:'Legacy UPI proof submission is disabled for new orders. Please contact GHAROMI support.'}));

// Admin: private pages and APIs.
app.get(['/admin','/admin/orders'],adminAuth,(req,res)=>res.sendFile(path.join(__dirname,'admin.html')));
app.get('/admin/api/orders',adminAuth,(req,res)=>{
  const rows=db.prepare(`SELECT order_no,created_at,customer_name,phone,email,address,landmark,city,state,pincode,quantity,unit_price_paise,total_paise,payment_method,payment_status,order_status,razorpay_order_id,razorpay_payment_id,upi_transaction_ref,tracking_number,admin_note,updated_at,items_json FROM orders ORDER BY id DESC LIMIT 500`).all();
  const summary=db.prepare(`SELECT COUNT(*) AS total_orders,
    SUM(CASE WHEN payment_status NOT IN ('PAID - VERIFIED','MANUALLY VERIFIED BY ADMIN') AND order_status <> 'CANCELLED' THEN 1 ELSE 0 END) AS pending_orders,
    SUM(CASE WHEN payment_status IN ('PAID - VERIFIED','MANUALLY VERIFIED BY ADMIN') THEN 1 ELSE 0 END) AS verified_orders,
    COALESCE(SUM(CASE WHEN payment_status IN ('PAID - VERIFIED','MANUALLY VERIFIED BY ADMIN') AND order_status <> 'CANCELLED' THEN total_paise ELSE 0 END),0) AS verified_revenue_paise,
    COALESCE(SUM(CASE WHEN date(created_at,'+05:30')=date('now','+05:30') THEN 1 ELSE 0 END),0) AS today_orders FROM orders`).get();
  res.setHeader('Cache-Control','no-store');res.json({orders:rows,summary});
});
app.get('/admin/api/products',adminAuth,(req,res)=>{
  const rows=db.prepare('SELECT id,name,description,price_paise,compare_at_price_paise,image_url,stock,is_active,created_at,updated_at FROM products ORDER BY id DESC').all();
  res.setHeader('Cache-Control','no-store');res.json({products:rows});
});
app.post('/admin/api/products',adminAuth,adminActionLimiter,(req,res)=>{
  if(!requireSameOriginJson(req,res))return;
  try{const body=req.body||{};const imageUrl=saveUploadedProductImage(body.imageUpload);const p=normaliseProduct({...body,imageUrl:imageUrl||body.imageUrl});const t=nowIso();const result=db.prepare(`INSERT INTO products(name,description,price_paise,compare_at_price_paise,image_url,stock,is_active,created_at,updated_at) VALUES(@name,@description,@price_paise,@compare_at_price_paise,@image_url,@stock,@is_active,@created_at,@updated_at)`).run({...p,created_at:t,updated_at:t});res.json({success:true,id:result.lastInsertRowid});}
  catch(e){res.status(400).json({error:e.message});}
});
app.put('/admin/api/products/:id',adminAuth,adminActionLimiter,(req,res)=>{
  if(!requireSameOriginJson(req,res))return;
  try{const id=Number(req.params.id);if(!Number.isInteger(id)||!db.prepare('SELECT id FROM products WHERE id=?').get(id))return res.status(404).json({error:'Product not found.'});const body=req.body||{};const imageUrl=saveUploadedProductImage(body.imageUpload);const p=normaliseProduct({...body,imageUrl:imageUrl||body.imageUrl});db.prepare(`UPDATE products SET name=@name,description=@description,price_paise=@price_paise,compare_at_price_paise=@compare_at_price_paise,image_url=@image_url,stock=@stock,is_active=@is_active,updated_at=@updated_at WHERE id=@id`).run({...p,id,updated_at:nowIso()});res.json({success:true});}
  catch(e){res.status(400).json({error:e.message});}
});
app.delete('/admin/api/products/:id',adminAuth,adminActionLimiter,(req,res)=>{
  const id=Number(req.params.id);if(!Number.isInteger(id))return res.status(400).json({error:'Invalid product.'});
  const result=db.prepare('UPDATE products SET is_active=0,updated_at=? WHERE id=?').run(nowIso(),id);
  if(!result.changes)return res.status(404).json({error:'Product not found.'});res.json({success:true,message:'Product archived. Past order records are preserved.'});
});
app.post('/admin/orders/:orderNo/verify-payment',adminAuth,adminActionLimiter,(req,res)=>{
  if(!requireSameOriginJson(req,res))return;
  if(req.body?.confirmBankCredit!==true)return res.status(400).json({error:'Confirm the actual bank credit before marking this order verified.'});
  const orderNo=clean(req.params.orderNo,40);const order=db.prepare('SELECT order_no,payment_method,payment_status FROM orders WHERE order_no=?').get(orderNo);
  if(!order||order.payment_method!=='UPI QR')return res.status(404).json({error:'Legacy UPI order not found.'});
  if(order.payment_status!=='MANUALLY VERIFIED BY ADMIN')db.prepare(`UPDATE orders SET payment_status='MANUALLY VERIFIED BY ADMIN',order_status='PAID - READY TO PROCESS',updated_at=? WHERE order_no=?`).run(nowIso(),orderNo);
  res.json({success:true,orderNo});
});
app.post('/admin/api/orders/:orderNo/update',adminAuth,adminActionLimiter,(req,res)=>{
  if(!requireSameOriginJson(req,res))return;
  const orderNo=clean(req.params.orderNo,40);const order=db.prepare('SELECT order_no,payment_method,payment_status,order_status,tracking_number FROM orders WHERE order_no=?').get(orderNo);
  if(!order)return res.status(404).json({error:'Order not found.'});
  const allowed=new Set(['PAYMENT INITIATED','AWAITING PAYMENT','PAYMENT FAILED','PAID - READY TO PROCESS','PAID - STOCK CHECK REQUIRED','PACKED','SHIPPED','DELIVERED','CANCELLED','AWAITING CUSTOMER PAYMENT','PAYMENT VERIFICATION REQUIRED']);
  const status=req.body?.orderStatus===undefined?order.order_status:clean(req.body.orderStatus,60).toUpperCase();
  const tracking=req.body?.trackingNumber===undefined?null:clean(req.body.trackingNumber,100);
  const note=req.body?.adminNote===undefined?null:clean(req.body.adminNote,1000);
  if(!allowed.has(status))return res.status(400).json({error:'Invalid order status.'});
  const isPaid=['PAID - VERIFIED','MANUALLY VERIFIED BY ADMIN'].includes(order.payment_status);
  if(['PAID - READY TO PROCESS','PACKED','SHIPPED','DELIVERED'].includes(status)&&!isPaid)return res.status(400).json({error:'Payment must be verified before processing or dispatching this order.'});
  if(status==='SHIPPED'&&!(tracking||order.tracking_number))return res.status(400).json({error:'Add the courier AWB / tracking number before marking the order shipped.'});
  if(status==='DELIVERED'&&order.order_status!=='SHIPPED'&&!order.tracking_number&&!tracking)return res.status(400).json({error:'Mark the order shipped and add tracking before marking delivered.'});
  db.prepare('UPDATE orders SET order_status=?,tracking_number=COALESCE(?,tracking_number),admin_note=COALESCE(?,admin_note),updated_at=? WHERE order_no=?').run(status,tracking,note,nowIso(),orderNo);
  res.json({success:true,orderNo});
});

// Release stock reserved for payment attempts that were never completed.
function releaseExpiredOrders(){
  const expired=db.prepare(`SELECT * FROM orders WHERE payment_method='RAZORPAY' AND payment_status='PAYMENT INITIATED' AND stock_released=0 AND created_at < ?`).all(new Date(Date.now()-2*60*60*1000).toISOString());
  for(const order of expired){
    const items=JSON.parse(order.items_json||'[]');
    const tx=db.transaction(()=>{
      for(const item of items)if(item.stockTracked)db.prepare('UPDATE products SET stock=stock+?,updated_at=? WHERE id=?').run(item.quantity,nowIso(),item.productId);
      db.prepare(`UPDATE orders SET payment_status='PAYMENT EXPIRED',order_status='PAYMENT FAILED',stock_released=1,updated_at=? WHERE order_no=? AND payment_status='PAYMENT INITIATED' AND stock_released=0`).run(nowIso(),order.order_no);
    });
    tx();
  }
}
setInterval(()=>{try{releaseExpiredOrders();}catch(e){console.error('Stock expiry cleanup failed:',e.message);}},15*60*1000).unref();

app.get('/api/health',(req,res)=>res.json({ok:true,razorpayConfigured:Boolean(RAZORPAY_KEY_ID&&RAZORPAY_KEY_SECRET),database:'sqlite'}));
app.use('/assets',express.static(path.join(__dirname,'public','assets'),{maxAge:'7d',immutable:true}));
app.use('/uploads',express.static(path.join(dataDir,'uploads'),{maxAge:'1d'}));
app.use(express.static(path.join(__dirname,'public')));
app.get('*',(req,res)=>res.sendFile(path.join(__dirname,'public','index.html')));
app.listen(PORT,'0.0.0.0',()=>console.log(`GHAROMI store + admin listening on ${PORT}`));
