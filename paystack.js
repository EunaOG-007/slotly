import crypto from 'node:crypto';

const BASE = 'https://api.paystack.co';
const KEY = () => process.env.PAYSTACK_SECRET_KEY || '';

/** True when no Paystack key is set: the app uses a fake pay page so you can test locally. */
export const isMock = () => !KEY();

async function call(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    headers: { Authorization: `Bearer ${KEY()}`, 'Content-Type': 'application/json' },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.status === false) {
    throw new Error(json.message || `Paystack error ${res.status}`);
  }
  return json.data;
}

/** Start a payment. Amount is in kobo. Returns { authorization_url, reference }. */
export function initialize({ email, amountKobo, reference, callbackUrl, metadata }) {
  return call('/transaction/initialize', {
    method: 'POST',
    body: JSON.stringify({
      email,
      amount: amountKobo,
      reference,
      callback_url: callbackUrl,
      currency: 'NGN',
      metadata,
    }),
  });
}

/** Ask Paystack whether a reference was paid, and for how much. */
export function verify(reference) {
  return call(`/transaction/verify/${encodeURIComponent(reference)}`);
}

/** Check the x-paystack-signature header against the raw request body. */
export function validSignature(rawBody, signature) {
  if (!KEY() || !signature || !rawBody) return false;
  const expected = crypto.createHmac('sha512', KEY()).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
