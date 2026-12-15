# Slotly

Online booking for Nigerian salons, braiders, barbers and small clinics.
Clients pick a service and time on a shareable link, pay a deposit through Paystack, and get a confirmation plus reminders (24 hours and 2 hours before) by WhatsApp and SMS through Termii.

## Try it locally

```bash
npm install
npm start          # http://localhost:3000
npm test           # end-to-end checks
```

With no keys set it runs in test mode: payments use a fake "Pay" page, and messages are printed to the console instead of sent. You can click through the whole flow:

1. Open `/`, create a business, add a service on the dashboard.
2. Open your booking link (`/b/your-name`) in another tab and book a slot.
3. Click the fake Pay button. The booking turns confirmed, and the console shows the confirmation messages.

Requires Node 22.13 or newer (it uses the built-in SQLite, so there is nothing native to compile).

## Going live

1. **Paystack.** Create an account, finish business verification, and copy your secret key into `PAYSTACK_SECRET_KEY`. In the Paystack dashboard (Settings, API Keys & Webhooks) set the webhook URL to `https://YOUR-DOMAIN/webhooks/paystack`. Test with `sk_test_` keys first.
2. **Termii.** Create an account and get an API key (`TERMII_API_KEY`). SMS needs a registered sender ID, and WhatsApp needs an approved WhatsApp sender on Termii. Both approvals take time, so apply early. Until approved, set the business's "Send reminders by" setting to whichever channel works.
3. **Host it.** Any host that runs Node and has a persistent disk works (Railway, Render, Fly.io, a VPS). Set the variables from `.env.example`, set `BASE_URL` to your real https address, and point `DB_PATH` at the persistent disk. Back that file up.

## How it works

- Times are stored in Nigeria time (UTC+1, no daylight saving).
- An unpaid booking holds its slot for 15 minutes. Paid bookings are confirmed by the Paystack webhook, with the redirect back to the site as a backup. The amount is checked against what was charged.
- If a customer pays after their hold expired and someone else took the slot, the booking is marked "needs refund" on the owner's dashboard rather than double-booking.
- Reminders run from a loop inside the server, every minute. If the server is down, reminders are delayed, not lost.

## Known limits (worth fixing before many customers)

- No password reset, email verification or login rate limiting yet.
- Clients can't reschedule or cancel themselves; the owner cancels from the dashboard.
- Refunds are done by hand in the Paystack dashboard.
- One calendar per business (no per-staff schedules).
- Termii request fields and channel names are written from their public docs. Check them against your account on the first real send; the `messages` table records each response.
- Charging for the app itself (the monthly fee) isn't built in. Collect it by hand via Paystack payment links at first.
