// The limits of one sales day at the store, for asking a POS for that day.
//
// The store's clock is Eastern time, which is five hours behind UTC in winter
// and four in summer. A fixed "-05:00" made every summer day start and end one
// hour late: a sale rung at 23:30 landed on the next day. The offset is read
// from the time zone for the date asked, so the two days a year the clocks
// change are right as well (the day then starts and ends on different offsets).

export const POS_TIME_ZONE = 'America/Toronto';

// Minutes east of UTC at one instant in the zone (-300 in winter, -240 in summer).
function offsetMinutesAt(instantMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(new Date(instantMs));
  const name = (parts.find(p => p.type === 'timeZoneName') || {}).value || 'GMT';
  const m = /GMT([+-])(\d{1,2})(?::?(\d{2}))?/.exec(name);
  if (!m) return 0; // "GMT" alone is UTC
  const minutes = Number(m[2]) * 60 + Number(m[3] || 0);
  return m[1] === '-' ? -minutes : minutes;
}

const pad = (n) => String(n).padStart(2, '0');

// "-04:00" or "-05:00" for a wall-clock time on a date at the store.
export function zoneOffsetFor(dateStr, timeStr, timeZone = POS_TIME_ZONE) {
  const wallAsUtc = Date.parse(`${dateStr}T${timeStr}Z`);
  if (!Number.isFinite(wallAsUtc)) throw new Error(`Invalid date: ${dateStr}`);
  // First guess from the wall time read as UTC, then once more from the instant
  // that guess gives: enough for any time that exists on the store's clock.
  let off = offsetMinutesAt(wallAsUtc, timeZone);
  off = offsetMinutesAt(wallAsUtc - off * 60000, timeZone);
  const abs = Math.abs(off);
  return `${off < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// { begin, end } as ISO text with the store's offset, and the same two instants
// in milliseconds for a POS that wants numbers.
export function posDayBounds(dateStr, timeZone = POS_TIME_ZONE) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) throw new Error(`Invalid date: ${dateStr}`);
  const begin = `${dateStr}T00:00:00${zoneOffsetFor(dateStr, '00:00:00', timeZone)}`;
  const endOffset = zoneOffsetFor(dateStr, '23:59:59', timeZone);
  const end = `${dateStr}T23:59:59${endOffset}`;
  const endMs = Date.parse(end);
  // The last instant of the day, for a range whose end is included: a sale rung
  // in the last second of the day is not left out.
  return { begin, end, beginMs: Date.parse(begin), endMs, endLast: `${dateStr}T23:59:59.999${endOffset}`, endLastMs: endMs + 999 };
}

// The hour (0-23) a sale happened, on the store's clock. The computer running
// the import may sit in another time zone, so its own clock is not used.
export function posHourOf(when, timeZone = POS_TIME_ZONE) {
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) return null;
  const h = new Intl.DateTimeFormat('en-CA', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(d);
  const n = parseInt(h, 10);
  return Number.isFinite(n) ? n % 24 : null;
}

// The calendar day (YYYY-MM-DD) of a moment, on the store's clock.
export function posDateOf(when, timeZone = POS_TIME_ZONE) {
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

