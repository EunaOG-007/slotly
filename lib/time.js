// Nigeria is UTC+1 all year (no daylight saving). Bookings are stored as
// local wall-clock strings 'YYYY-MM-DDTHH:MM', so string comparison works.

const pad = (n) => String(n).padStart(2, '0');

/** Current local Nigeria time as 'YYYY-MM-DDTHH:MM'. */
export function nowLocal() {
  return new Date(Date.now() + 3600_000).toISOString().slice(0, 16);
}

/** Add minutes to a local string (arithmetic done in UTC, so no tz surprises). */
export function addMinutes(local, mins) {
  return new Date(Date.parse(local + ':00Z') + mins * 60_000).toISOString().slice(0, 16);
}

/** Minutes from now (local) until the given local time. */
export function minutesUntil(local) {
  return (Date.parse(local + ':00Z') - Date.parse(nowLocal() + ':00Z')) / 60_000;
}

/** Day of week (0 = Sunday) for a 'YYYY-MM-DD' date. */
export function weekday(date) {
  return new Date(date + 'T12:00:00Z').getUTCDay();
}

export function isValidDate(s) {
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T12:00:00Z'));
}

export function isValidLocal(s) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + ':00Z'));
}

export function slotLabel(local) {
  const [d, t] = local.split('T');
  const [h, m] = t.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const dt = new Date(d + 'T12:00:00Z');
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${days[dt.getUTCDay()]} ${dt.getUTCDate()} ${months[dt.getUTCMonth()]}, ${h12}:${pad(m)} ${ampm}`;
}
