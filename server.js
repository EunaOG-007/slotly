import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import db from './db.js';
import * as paystack from './lib/paystack.js';
import { normalizePhone, notify } from './lib/messaging.js';
import { confirmBooking, getSlots, isSlotFree, startReminderLoop } from './lib/bookings.js';
import { addMinutes, isValidDate, isValidLocal, nowLocal, slotLabel } from './lib/time.js';

const PORT = Number(process.env.PORT) || 3000;
// Accept BASE_URL with or without "https://" (a bare domain used to break the Paystack redirect).
const rawBase = (process.env.BASE_URL || process.env.RAILWAY_PUBLIC_DOMAIN || `http://localhost:${PORT}`).trim();
const BASE_URL = (/^https?:\/\//i.test(rawBase) ? rawBase : `https://${rawBase}`).replace(/\/+$/, '');
const IS_PROD = process.env.NODE_ENV === 'production';
const here = path.dirname(fileURLToPath(import.meta.url));

export const app = express();
app.disable('x-powered-by');
// Keep the raw body: Paystack's webhook signature is computed over it.
app.use(express.json({ limit: '100kb', verify: (req, _res, buf) => (req.rawBody = buf) }));
app.use(express.static(path.join(here, 'public')));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (res, code, message) => res.status(code).json({ error: message });
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const RESERVED = new Set(['api', 'b', 'pay', 'webhooks', 'dashboard', 'admin', 'static']);

/* ---------------------------- auth helpers ---------------------------- */

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function checkPassword(pw, stored) {
  const [saltHex, hashHex] = stored.split(':');
  const hash = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(hashHex, 'hex');
  return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
}
function readCookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}
function startSession(res, businessId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, business_id) VALUES (?, ?)').run(token, businessId);
  res.setHeader(
    'Set-Cookie',
    `slotly=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 30}${IS_PROD ? '; Secure' : ''}`
  );
}
function requireAuth(req, res, next) {
  const token = readCookie(req, 'slotly');
  const row = token
    ? db
        .prepare(
          `SELECT b.* FROM sessions s JOIN businesses b ON b.id = s.business_id
           WHERE s.token = ? AND s.created_at > datetime('now', '-30 days')`
        )
        .get(token)
    : null;
  if (!row) return fail(res, 401, 'Please log in.');
  req.biz = row;
  next();
}
const publicBiz = (b) => ({
  id: b.id, slug: b.slug, name: b.name, email: b.email, phone: b.phone,
  open_hour: b.open_hour, close_hour: b.close_hour, days_open: b.days_open,
  deposit_pct: b.deposit_pct, channels: b.channels,
});

/* ------------------------------ owner API ------------------------------ */

app.post('/api/signup', wrap(async (req, res) => {
  const { name, email, password, slug } = req.body || {};
  if (!name?.trim() || !email?.includes('@') || (password || '').length < 8)
    return fail(res, 400, 'Enter a business name, a valid email and a password of at least 8 characters.');
  const s = String(slug || '').toLowerCase().trim();
  if (!SLUG_RE.test(s) || RESERVED.has(s))
    return fail(res, 400, 'Link name must be 3–40 letters, numbers or hyphens.');
  if (db.prepare('SELECT 1 FROM businesses WHERE slug = ? OR email = ?').get(s, email.toLowerCase()))
    return fail(res, 409, 'That link name or email is already taken.');

  const info = db
    .prepare('INSERT INTO businesses (slug, name, email, password_hash) VALUES (?,?,?,?)')
    .run(s, name.trim(), email.toLowerCase().trim(), hashPassword(password));
  startSession(res, Number(info.lastInsertRowid));
  res.json({ ok: true });
}));

app.post('/api/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  const b = db.prepare('SELECT * FROM businesses WHERE email = ?').get(String(email || '').toLowerCase());
  if (!b || !checkPassword(String(password || ''), b.password_hash))
    return fail(res, 401, 'Wrong email or password.');
  startSession(res, b.id);
  res.json({ ok: true });
}));

app.post('/api/logout', (req, res) => {
  const token = readCookie(req, 'slotly');
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.setHeader('Set-Cookie', 'slotly=; Max-Age=0; Path=/');
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  const services = db.prepare('SELECT * FROM services WHERE business_id = ? AND active = 1 ORDER BY id').all(req.biz.id);
  res.json({ business: publicBiz(req.biz), services, bookingUrl: `${BASE_URL}/b/${req.biz.slug}`, mock: paystack.isMock() });
});

app.put('/api/settings', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const cur = req.biz;
  const open = Number.isInteger(b.open_hour) ? b.open_hour : cur.open_hour;
  const close = Number.isInteger(b.close_hour) ? b.close_hour : cur.close_hour;
  if (open < 0 || close > 24 || open >= close) return fail(res, 400, 'Opening hour must be before closing hour.');
  const days = Array.isArray(b.days_open) ? b.days_open.map(Number).filter((d) => d >= 0 && d <= 6) : cur.days_open.split(',').map(Number);
  const dep = Number.isInteger(b.deposit_pct) ? b.deposit_pct : cur.deposit_pct;
  if (dep < 0 || dep > 100) return fail(res, 400, 'Deposit must be between 0 and 100 percent.');
  const channels = ['both', 'sms', 'whatsapp'].includes(b.channels) ? b.channels : cur.channels;
  let phone = cur.phone;
  if (b.phone !== undefined) {
    phone = b.phone ? normalizePhone(b.phone) : null;
    if (b.phone && !phone) return fail(res, 400, 'That phone number does not look like a Nigerian number.');
  }
  db.prepare(
    `UPDATE businesses SET name = ?, phone = ?, open_hour = ?, close_hour = ?, days_open = ?, deposit_pct = ?, channels = ? WHERE id = ?`
  ).run((b.name || cur.name).trim(), phone, open, close, [...new Set(days)].sort().join(','), dep, channels, cur.id);
  res.json({ ok: true });
}));

app.post('/api/services', requireAuth, (req, res) => {
  const { name, duration_min, price_naira } = req.body || {};
  const dur = Number(duration_min);
  const price = Math.round(Number(price_naira) * 100);
  if (!name?.trim() || !(dur >= 15 && dur <= 480) || !(price >= 0))
    return fail(res, 400, 'Enter a name, a duration (15–480 minutes) and a price.');
  const info = db
    .prepare('INSERT INTO services (business_id, name, duration_min, price_kobo) VALUES (?,?,?,?)')
    .run(req.biz.id, name.trim().slice(0, 80), Math.round(dur), price);
  res.json({ ok: true, id: Number(info.lastInsertRowid) });
});

app.delete('/api/services/:id', requireAuth, (req, res) => {
  db.prepare('UPDATE services SET active = 0 WHERE id = ? AND business_id = ?').run(req.params.id, req.biz.id);
  res.json({ ok: true });
});

app.get('/api/bookings', requireAuth, (req, res) => {
  const rows = db
    .prepare(
      `SELECT b.id, b.client_name, b.client_phone, b.start_at, b.status, b.deposit_kobo, s.name AS service_name, s.price_kobo
       FROM bookings b JOIN services s ON s.id = b.service_id
       WHERE b.business_id = ? AND b.status != 'pending' AND b.start_at >= ?
       ORDER BY b.start_at LIMIT 200`
    )
    .all(req.biz.id, req.query.all ? '0000' : nowLocal().slice(0, 10));
  res.json({ bookings: rows.map((r) => ({ ...r, label: slotLabel(r.start_at) })) });
});

app.post('/api/bookings/:id/cancel', requireAuth, wrap(async (req, res) => {
  const b = db.prepare('SELECT * FROM bookings WHERE id = ? AND business_id = ?').get(req.params.id, req.biz.id);
  if (!b) return fail(res, 404, 'Booking not found.');
  if (b.status === 'cancelled') return res.json({ ok: true });
  db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(b.id);
  await notify({
    bookingId: b.id,
    phone: b.client_phone,
    text: `Hi ${b.client_name}, your booking at ${req.biz.name} on ${slotLabel(b.start_at)} has been cancelled.` +
      (req.biz.phone ? ` Please call ${req.biz.phone}.` : ''),
    channels: req.biz.channels,
  });
  res.json({ ok: true });
}));

/* ----------------------------- public booking ----------------------------- */

function findBiz(slug) {
  return db.prepare('SELECT * FROM businesses WHERE slug = ?').get(String(slug).toLowerCase());
}

app.get('/api/public/:slug', (req, res) => {
  const b = findBiz(req.params.slug);
  if (!b) return fail(res, 404, 'Business not found.');
  const services = db
    .prepare('SELECT id, name, duration_min, price_kobo FROM services WHERE business_id = ? AND active = 1 ORDER BY id')
    .all(b.id)
    .map((s) => ({ ...s, deposit_kobo: Math.round((s.price_kobo * b.deposit_pct) / 100) }));
  res.json({ name: b.name, phone: b.phone, deposit_pct: b.deposit_pct, days_open: b.days_open, services, today: nowLocal().slice(0, 10) });
});

app.get('/api/public/:slug/slots', (req, res) => {
  const b = findBiz(req.params.slug);
  if (!b) return fail(res, 404, 'Business not found.');
  const s = db.prepare('SELECT * FROM services WHERE id = ? AND business_id = ? AND active = 1').get(req.query.service_id, b.id);
  if (!s || !isValidDate(String(req.query.date))) return fail(res, 400, 'Pick a service and a date.');
  res.json({ slots: getSlots(b, s.duration_min, String(req.query.date)) });
});

app.post('/api/public/:slug/book', wrap(async (req, res) => {
  const biz = findBiz(req.params.slug);
  if (!biz) return fail(res, 404, 'Business not found.');
  const { service_id, start_at, name, phone, email } = req.body || {};

  const service = db.prepare('SELECT * FROM services WHERE id = ? AND business_id = ? AND active = 1').get(service_id, biz.id);
  const clientPhone = normalizePhone(phone);
  if (!service) return fail(res, 400, 'Pick a service.');
  if (!name?.trim()) return fail(res, 400, 'Enter your name.');
  if (!clientPhone) return fail(res, 400, 'Enter a valid Nigerian phone number, e.g. 0803 123 4567.');
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, 'That email does not look right.');
  if (!isValidLocal(start_at)) return fail(res, 400, 'Pick a time.');

  // The chosen time must be one we'd actually offer (open hours, not taken, not in the past).
  const [date, time] = start_at.split('T');
  if (!getSlots(biz, service.duration_min, date).includes(time))
    return fail(res, 409, 'Sorry, that time is no longer available. Please pick another.');
  const end_at = addMinutes(start_at, service.duration_min);
  if (!isSlotFree(biz.id, start_at, end_at)) return fail(res, 409, 'Sorry, that time was just taken.');

  const deposit = Math.round((service.price_kobo * biz.deposit_pct) / 100);
  const reference = 'slt_' + crypto.randomBytes(10).toString('hex');
  db.prepare(
    `INSERT INTO bookings (business_id, service_id, client_name, client_phone, client_email, start_at, end_at, reference, deposit_kobo)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(biz.id, service.id, name.trim().slice(0, 80), clientPhone, email || null, start_at, end_at, reference, deposit);

  // No deposit required: confirm straight away.
  if (deposit <= 0) {
    await confirmBooking(reference);
    return res.json({ confirmed: true, reference });
  }

  if (paystack.isMock()) return res.json({ authorization_url: `${BASE_URL}/pay/mock/${reference}` });

  try {
    const init = await paystack.initialize({
      email: email || `guest-${reference}@guest.example.com`,
      amountKobo: deposit,
      reference,
      callbackUrl: `${BASE_URL}/pay/callback`,
      metadata: { business: biz.slug, service: service.name, start_at },
    });
    res.json({ authorization_url: init.authorization_url });
  } catch (err) {
    db.prepare("UPDATE bookings SET status = 'cancelled' WHERE reference = ?").run(reference);
    console.error('paystack init failed:', err.message);
    fail(res, 502, 'Could not start the payment. Please try again.');
  }
}));

/* -------------------------------- payments -------------------------------- */

const slugFor = (booking) => db.prepare('SELECT slug FROM businesses WHERE id = ?').get(booking.business_id).slug;

// Where Paystack sends the customer after paying.
app.get('/pay/callback', wrap(async (req, res) => {
  const ref = String(req.query.reference || req.query.trxref || '');
  const b = db.prepare('SELECT * FROM bookings WHERE reference = ?').get(ref);
  if (!b) return res.status(404).send('Unknown payment reference.');
  console.log(`[callback] hit for ${ref}`);
  try {
    const data = await paystack.verify(ref);
    console.log(`[callback] verify: status=${data.status} amount=${data.amount} expected=${b.deposit_kobo}`);
    if (data.status === 'success' && data.amount === b.deposit_kobo) await confirmBooking(ref);
  } catch (err) {
    console.error('verify failed:', err.message); // the webhook will still confirm it
  }
  const final = db.prepare('SELECT status FROM bookings WHERE reference = ?').get(ref);
  res.redirect(`/b/${slugFor(b)}?status=${final.status}`);
}));

// Paystack's server-to-server notification: the reliable way to learn a payment succeeded.
app.post('/webhooks/paystack', wrap(async (req, res) => {
  if (!paystack.validSignature(req.rawBody, req.headers['x-paystack-signature'])) {
    console.warn('[webhook] rejected: signature did not match PAYSTACK_SECRET_KEY');
    return res.sendStatus(401);
  }
  const { event, data } = req.body || {};
  console.log(`[webhook] ${event} ref=${data?.reference}`);
  if (event === 'charge.success' && data?.reference) {
    const b = db.prepare('SELECT * FROM bookings WHERE reference = ?').get(data.reference);
    if (b && data.status === 'success' && data.amount === b.deposit_kobo) await confirmBooking(b.reference);
  }
  res.sendStatus(200);
}));

// Local-testing stand-in for Paystack (only exists when PAYSTACK_SECRET_KEY is unset).
app.get('/pay/mock/:ref', (req, res) => {
  if (!paystack.isMock()) return res.sendStatus(404);
  const b = db.prepare('SELECT * FROM bookings WHERE reference = ?').get(req.params.ref);
  if (!b) return res.sendStatus(404);
  res.type('html').send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<body style="font-family:system-ui;max-width:380px;margin:12vh auto;padding:0 20px;text-align:center">
<h2>Test payment</h2><p>No Paystack key is set, so this is a fake payment page.</p>
<p><b>₦${(b.deposit_kobo / 100).toLocaleString('en-NG')}</b></p>
<form method=post action="/pay/mock/${b.reference}/confirm"><button style="padding:12px 24px;font-size:16px">Pay (fake)</button></form></body>`);
});
app.post('/pay/mock/:ref/confirm', express.urlencoded({ extended: false }), wrap(async (req, res) => {
  if (!paystack.isMock()) return res.sendStatus(404);
  const b = await confirmBooking(req.params.ref);
  if (!b) return res.sendStatus(404);
  res.redirect(`/b/${slugFor(b)}?status=${b.status}`);
}));

/* --------------------------------- pages --------------------------------- */

const page = (file) => (_req, res) => res.sendFile(path.join(here, 'public', file));
app.get('/dashboard', page('dashboard.html'));
app.get('/b/:slug', page('book.html'));

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  app.listen(PORT, () => {
    console.log(`Slotly running at ${BASE_URL}`);
    console.log(paystack.isMock() ? '  payments: MOCK (set PAYSTACK_SECRET_KEY for real ones)' : '  payments: Paystack');
    console.log(process.env.TERMII_API_KEY ? '  messages: Termii' : '  messages: DRY-RUN (set TERMII_API_KEY to really send)');
    startReminderLoop();
  });
}
