import db from '../db.js';
import { addMinutes, minutesUntil, nowLocal, slotLabel, weekday } from './time.js';
import { notify } from './messaging.js';
import * as paystack from './paystack.js';

const HOLD_MINUTES = 15; // an unpaid booking holds its slot this long
const STEP_MIN = 30;
const LEAD_MIN = 60; // can't book less than an hour ahead

/** Bookings that currently block a time range for this business. */
function blockingBookings(businessId, fromLocal, toLocal) {
  return db
    .prepare(
      `SELECT start_at, end_at FROM bookings
       WHERE business_id = ? AND start_at < ? AND end_at > ?
         AND (status = 'confirmed'
              OR (status = 'pending' AND created_at > datetime('now', ?)))`
    )
    .all(businessId, toLocal, fromLocal, `-${HOLD_MINUTES} minutes`);
}

export function isSlotFree(businessId, startAt, endAt) {
  return blockingBookings(businessId, startAt, endAt).length === 0;
}

/** Free start times ('HH:MM') on a date for a service of the given length. */
export function getSlots(business, durationMin, date) {
  const days = business.days_open.split(',').filter(Boolean).map(Number);
  if (!days.includes(weekday(date))) return [];

  const open = addMinutes(`${date}T00:00`, business.open_hour * 60);
  const close = addMinutes(`${date}T00:00`, business.close_hour * 60); // close_hour 24 rolls to midnight
  const taken = blockingBookings(business.id, open, close);
  const earliest = addMinutes(nowLocal(), LEAD_MIN);

  const slots = [];
  for (let start = open; ; start = addMinutes(start, STEP_MIN)) {
    const end = addMinutes(start, durationMin);
    if (end > close) break;
    if (start < earliest) continue;
    if (taken.some((b) => b.start_at < end && b.end_at > start)) continue;
    slots.push(start.slice(11));
  }
  return slots;
}

const naira = (kobo) => '₦' + (kobo / 100).toLocaleString('en-NG');

function confirmationText(b, business, service) {
  const dep = b.deposit_kobo > 0 ? ` Deposit paid: ${naira(b.deposit_kobo)}.` : '';
  return (
    `Hi ${b.client_name}, your booking at ${business.name} is confirmed: ` +
    `${service.name}, ${slotLabel(b.start_at)}.${dep} ` +
    (business.phone ? `Questions? Call ${business.phone}.` : '')
  ).trim();
}

/**
 * Mark a booking paid/confirmed. Safe to call twice (callback + webhook both do).
 * Returns the booking, or null if the reference is unknown.
 */
export async function confirmBooking(reference) {
  const b = db.prepare('SELECT * FROM bookings WHERE reference = ?').get(reference);
  if (!b) return null;
  if (b.status !== 'pending') return b; // already handled

  // If the hold expired and someone else took the slot, don't double-book.
  const clash = db
    .prepare(
      `SELECT 1 FROM bookings WHERE business_id = ? AND status = 'confirmed'
       AND id != ? AND start_at < ? AND end_at > ?`
    )
    .get(b.business_id, b.id, b.end_at, b.start_at);
  if (clash) {
    db.prepare("UPDATE bookings SET status = 'conflict' WHERE id = ?").run(b.id);
    return db.prepare('SELECT * FROM bookings WHERE id = ?').get(b.id);
  }

  // Don't send a "24h before" reminder right after confirming a short-notice booking.
  const mins = minutesUntil(b.start_at);
  db.prepare(
    "UPDATE bookings SET status = 'confirmed', reminded_24h = ?, reminded_2h = ? WHERE id = ?"
  ).run(mins < 24 * 60 ? 1 : 0, mins < 120 ? 1 : 0, b.id);

  const business = db.prepare('SELECT * FROM businesses WHERE id = ?').get(b.business_id);
  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(b.service_id);
  await notify({
    bookingId: b.id,
    phone: b.client_phone,
    text: confirmationText(b, business, service),
    channels: business.channels,
  });
  return db.prepare('SELECT * FROM bookings WHERE id = ?').get(b.id);
}

/** Runs every minute: send 24-hour and 2-hour reminders for confirmed bookings. */
export async function sendDueReminders() {
  const rows = db
    .prepare(
      `SELECT b.*, s.name AS service_name, biz.name AS biz_name, biz.phone AS biz_phone, biz.channels
       FROM bookings b
       JOIN services s ON s.id = b.service_id
       JOIN businesses biz ON biz.id = b.business_id
       WHERE b.status = 'confirmed' AND b.start_at > ? AND (b.reminded_24h = 0 OR b.reminded_2h = 0)`
    )
    .all(nowLocal());

  for (const r of rows) {
    const mins = minutesUntil(r.start_at);
    let which = null;
    if (mins <= 120 && !r.reminded_2h) which = '2h';
    else if (mins <= 24 * 60 && mins > 120 && !r.reminded_24h) which = '24h';
    if (!which) continue;

    // Flag first so a slow send can't cause a duplicate on the next tick.
    db.prepare(`UPDATE bookings SET reminded_${which} = 1 ${which === '2h' ? ', reminded_24h = 1' : ''} WHERE id = ?`).run(r.id);

    const when = which === '2h' ? 'in about 2 hours' : 'tomorrow';
    const text =
      `Reminder: ${r.service_name} at ${r.biz_name} ${when} (${slotLabel(r.start_at)}). ` +
      (r.biz_phone ? `Need to reschedule? Call ${r.biz_phone}.` : '');
    await notify({ bookingId: r.id, phone: r.client_phone, text, channels: r.channels });
  }
}

/**
 * Safety net: ask Paystack about recent unpaid bookings and confirm any that were paid.
 * Covers a missed webhook or a customer who closed the tab before being redirected back.
 */
export async function reconcilePending() {
  if (paystack.isMock()) return 0;
  const rows = db
    .prepare(
      `SELECT reference, deposit_kobo FROM bookings
       WHERE status = 'pending' AND deposit_kobo > 0 AND created_at > datetime('now', '-3 hours')
       ORDER BY id DESC LIMIT 25`
    )
    .all();
  let confirmed = 0;
  for (const r of rows) {
    try {
      const data = await paystack.verify(r.reference);
      if (data.status === 'success' && data.amount === r.deposit_kobo) {
        const b = await confirmBooking(r.reference);
        if (b?.status === 'confirmed') {
          confirmed++;
          console.log(`[reconcile] confirmed ${r.reference} via Paystack verify`);
        }
      }
    } catch {
      // not paid yet, or Paystack doesn't know the reference: try again next minute
    }
  }
  return confirmed;
}

export function startReminderLoop() {
  const tick = () => {
    sendDueReminders().catch((e) => console.error('reminder loop:', e));
    reconcilePending().catch((e) => console.error('reconcile loop:', e));
  };
  tick();
  return setInterval(tick, 60_000);
}
