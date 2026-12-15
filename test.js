// End-to-end check of the booking flow. Runs against a throwaway in-memory database.
// Usage: npm test
process.env.DB_PATH = ':memory:';
delete process.env.PAYSTACK_SECRET_KEY;
delete process.env.TERMII_API_KEY;

import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const { app } = await import('./server.js');
const { default: db } = await import('./db.js');
const { sendDueReminders } = await import('./lib/bookings.js');
const { addMinutes, nowLocal } = await import('./lib/time.js');

const server = app.listen(0);
const base = `http://localhost:${server.address().port}`;
let passed = 0;
const ok = (name) => console.log(`  ok  ${name}`) || passed++;

async function req(method, url, { body, cookie, headers = {}, raw } = {}) {
  const res = await fetch(base + url, {
    method,
    redirect: 'manual',
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, res };
}
const msgCount = (where = '1=1') => db.prepare(`SELECT COUNT(*) c FROM messages WHERE ${where}`).get().c;

try {
  // --- owner signup + setup ---
  const su = await req('POST', '/api/signup', { body: { name: 'Amaka Braids', slug: 'amaka', email: 'a@x.com', password: 'password123' } });
  assert.equal(su.status, 200);
  const cookie = su.res.headers.get('set-cookie').split(';')[0];
  ok('signup creates account and session');

  assert.equal((await req('POST', '/api/signup', { body: { name: 'Dup', slug: 'amaka', email: 'b@x.com', password: 'password123' } })).status, 409);
  assert.equal((await req('POST', '/api/signup', { body: { name: 'X', slug: 'api', email: 'c@x.com', password: 'password123' } })).status, 400);
  assert.equal((await req('POST', '/api/login', { body: { email: 'a@x.com', password: 'wrong' } })).status, 401);
  assert.equal((await req('GET', '/api/bookings')).status, 401);
  ok('duplicate/reserved slug, bad login and unauthenticated access are rejected');

  const st = await req('PUT', '/api/settings', { cookie, body: { phone: '0803 123 4567', open_hour: 9, close_hour: 18, days_open: [0, 1, 2, 3, 4, 5, 6], deposit_pct: 30, channels: 'both' } });
  assert.equal(st.status, 200);
  assert.equal((await req('PUT', '/api/settings', { cookie, body: { open_hour: 18, close_hour: 9 } })).status, 400);
  const sv = await req('POST', '/api/services', { cookie, body: { name: 'Knotless braids', duration_min: 120, price_naira: 20000 } });
  assert.equal(sv.status, 200);
  const serviceId = sv.json.id;
  ok('settings and services save; invalid hours rejected');

  // --- public page + slots ---
  const pub = await req('GET', '/api/public/amaka');
  assert.equal(pub.json.services[0].deposit_kobo, 600000); // 30% of ₦20,000
  assert.equal((await req('GET', '/api/public/nope')).status, 404);
  const tomorrow = addMinutes(nowLocal(), 24 * 60).slice(0, 10);
  const slots = (await req('GET', `/api/public/amaka/slots?service_id=${serviceId}&date=${tomorrow}`)).json.slots;
  assert.equal(slots[0], '09:00');
  assert.equal(slots.at(-1), '16:00'); // a 2h service must finish by 18:00
  ok('deposit is 30% of price; slots respect opening hours and service length');

  // --- booking + hold ---
  const start = `${tomorrow}T10:00`;
  const body = { service_id: serviceId, start_at: start, name: 'Ngozi', phone: '0803 555 1234' };
  const b1 = await req('POST', '/api/public/amaka/book', { body });
  assert.equal(b1.status, 200);
  assert.match(b1.json.authorization_url, /\/pay\/mock\/slt_/);
  const ref = b1.json.authorization_url.split('/').pop();
  assert.equal(db.prepare('SELECT status FROM bookings WHERE reference=?').get(ref).status, 'pending');
  assert.equal(msgCount(), 0);
  ok('booking is created pending with a payment link; no message before payment');

  const after = (await req('GET', `/api/public/amaka/slots?service_id=${serviceId}&date=${tomorrow}`)).json.slots;
  assert.ok(!after.includes('10:00') && !after.includes('09:30') && !after.includes('11:30'));
  assert.ok(after.includes('08:00') === false && after.includes('12:00'));
  assert.equal((await req('POST', '/api/public/amaka/book', { body: { ...body, name: 'Someone else' } })).status, 409);
  ok('held slot (and overlapping times) cannot be double-booked');

  assert.equal((await req('POST', '/api/public/amaka/book', { body: { ...body, phone: '12345' } })).status, 400);
  assert.equal((await req('POST', '/api/public/amaka/book', { body: { ...body, start_at: `${tomorrow}T03:00` } })).status, 409);
  assert.equal((await req('POST', '/api/public/amaka/book', { body: { ...body, start_at: '2020-01-01T10:00' } })).status, 409);
  ok('bad phone, out-of-hours and past times are rejected');

  // --- payment confirmation ---
  const pay = await req('POST', `/pay/mock/${ref}/confirm`);
  assert.equal(pay.status, 302);
  assert.match(pay.res.headers.get('location'), /\/b\/amaka\?status=confirmed/);
  assert.equal(msgCount(`booking_id=(SELECT id FROM bookings WHERE reference='${ref}')`), 2);
  assert.deepEqual(db.prepare('SELECT channel FROM messages ORDER BY channel').all().map((m) => m.channel), ['sms', 'whatsapp']);
  await req('POST', `/pay/mock/${ref}/confirm`); // paying twice must not resend
  assert.equal(msgCount(), 2);
  ok('payment confirms booking and sends one SMS + one WhatsApp (idempotent)');

  // --- webhook signature ---
  const b2 = await req('POST', '/api/public/amaka/book', { body: { ...body, start_at: `${tomorrow}T14:00`, name: 'Chidi' } });
  const ref2 = b2.json.authorization_url.split('/').pop();
  const dep = db.prepare('SELECT deposit_kobo FROM bookings WHERE reference=?').get(ref2).deposit_kobo;
  const payload = JSON.stringify({ event: 'charge.success', data: { reference: ref2, status: 'success', amount: dep } });
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_dummy';
  const sig = (p) => crypto.createHmac('sha512', 'sk_test_dummy').update(p).digest('hex');
  assert.equal((await req('POST', '/webhooks/paystack', { raw: payload, headers: { 'Content-Type': 'application/json', 'x-paystack-signature': 'bad' } })).status, 401);
  const wrongAmt = JSON.stringify({ event: 'charge.success', data: { reference: ref2, status: 'success', amount: 100 } });
  assert.equal((await req('POST', '/webhooks/paystack', { raw: wrongAmt, headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sig(wrongAmt) } })).status, 200);
  assert.equal(db.prepare('SELECT status FROM bookings WHERE reference=?').get(ref2).status, 'pending');
  assert.equal((await req('POST', '/webhooks/paystack', { raw: payload, headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sig(payload) } })).status, 200);
  assert.equal(db.prepare('SELECT status FROM bookings WHERE reference=?').get(ref2).status, 'confirmed');
  delete process.env.PAYSTACK_SECRET_KEY;
  ok('webhook rejects bad signatures and wrong amounts, confirms valid payments');

  // --- reminders ---
  db.prepare('DELETE FROM messages').run();
  const soon = addMinutes(nowLocal(), 20 * 60);
  db.prepare(
    `INSERT INTO bookings (business_id, service_id, client_name, client_phone, start_at, end_at, status, reference)
     VALUES (1, ?, 'Ada', '2348035551234', ?, ?, 'confirmed', 'rem_test')`
  ).run(serviceId, soon, addMinutes(soon, 60));
  await sendDueReminders();
  assert.equal(msgCount("body LIKE 'Reminder:%' AND body LIKE '%tomorrow%'"), 2);
  await sendDueReminders();
  assert.equal(msgCount("body LIKE 'Reminder:%'"), 2);
  ok('24-hour reminder goes out once (SMS + WhatsApp), not repeated');

  const near = addMinutes(nowLocal(), 90);
  db.prepare(
    `INSERT INTO bookings (business_id, service_id, client_name, client_phone, start_at, end_at, status, reference)
     VALUES (1, ?, 'Bola', '2348035559999', ?, ?, 'confirmed', 'rem_test2')`
  ).run(serviceId, near, addMinutes(near, 60));
  await sendDueReminders();
  assert.equal(msgCount("body LIKE '%2 hours%'"), 2);
  ok('2-hour reminder goes out for imminent bookings');

  // --- cancel + isolation ---
  const other = await req('POST', '/api/signup', { body: { name: 'Other', slug: 'other', email: 'o@x.com', password: 'password123' } });
  const otherCookie = other.res.headers.get('set-cookie').split(';')[0];
  const bid = db.prepare('SELECT id FROM bookings WHERE reference=?').get(ref).id;
  assert.equal((await req('POST', `/api/bookings/${bid}/cancel`, { cookie: otherCookie })).status, 404);
  const before = msgCount();
  assert.equal((await req('POST', `/api/bookings/${bid}/cancel`, { cookie })).status, 200);
  assert.equal(db.prepare('SELECT status FROM bookings WHERE id=?').get(bid).status, 'cancelled');
  assert.equal(msgCount(), before + 2);
  const freed = (await req('GET', `/api/public/amaka/slots?service_id=${serviceId}&date=${tomorrow}`)).json.slots;
  assert.ok(freed.includes('10:00'));
  ok('owners can only cancel their own bookings; cancelling notifies the client and frees the slot');

  // --- pages ---
  for (const p of ['/', '/dashboard', '/b/amaka', '/style.css']) assert.equal((await req('GET', p)).status, 200);
  ok('all pages serve');

  console.log(`\nAll ${passed} checks passed.`);
} catch (err) {
  console.error('\nFAILED:', err);
  process.exitCode = 1;
} finally {
  server.close();
}
