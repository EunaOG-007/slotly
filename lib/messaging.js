import db from '../db.js';

// Termii (https://termii.com) is a Nigerian messaging API that supports SMS and WhatsApp.
// With no TERMII_API_KEY set, messages are only logged ("dry-run"), nothing is sent.
const API = process.env.TERMII_BASE_URL || 'https://api.ng.termii.com/api/sms/send';

/** '0803 123 4567' / '+234 803...' / '803...' -> '2348031234567'. Returns null if invalid. */
export function normalizePhone(input) {
  let d = String(input || '').replace(/\D/g, '');
  if (d.startsWith('234')) d = d.slice(3);
  else if (d.startsWith('0')) d = d.slice(1);
  return /^[789][01]\d{8}$/.test(d) ? '234' + d : null;
}

function log(bookingId, channel, phone, body, status, detail) {
  db.prepare(
    'INSERT INTO messages (booking_id, channel, to_phone, body, status, detail) VALUES (?,?,?,?,?,?)'
  ).run(bookingId ?? null, channel, phone, body, status, detail ?? null);
}

async function sendOne(bookingId, channel, phone, text) {
  const key = process.env.TERMII_API_KEY;
  if (!key) {
    console.log(`[dry-run ${channel}] to ${phone}: ${text}`);
    return log(bookingId, channel, phone, text, 'dry-run');
  }
  try {
    const res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: key,
        to: phone,
        from: process.env.TERMII_SENDER_ID || 'Slotly',
        sms: text,
        type: 'plain',
        // Termii channels: "generic" (SMS), "dnd" (SMS that reaches DND numbers), "whatsapp"
        channel: channel === 'whatsapp' ? 'whatsapp' : process.env.TERMII_SMS_CHANNEL || 'generic',
      }),
    });
    const body = await res.text();
    log(bookingId, channel, phone, text, res.ok ? 'sent' : 'failed', body.slice(0, 500));
  } catch (err) {
    log(bookingId, channel, phone, text, 'failed', String(err.message || err));
  }
}

/** Send a message by SMS, WhatsApp, or both (per the business's `channels` setting). */
export async function notify({ bookingId, phone, text, channels = 'both' }) {
  const jobs = [];
  if (channels === 'both' || channels === 'sms') jobs.push(sendOne(bookingId, 'sms', phone, text));
  if (channels === 'both' || channels === 'whatsapp') jobs.push(sendOne(bookingId, 'whatsapp', phone, text));
  await Promise.all(jobs);
}
