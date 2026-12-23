// Calendar days as YYYY-MM-DD. Service falls due on a day, not at a moment, so
// these don't shift between the time zones of the boat and its devices.

const DAY_MS = 24 * 3600 * 1000;

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// The day it is on the boat: in the server's time zone.
function dayOf(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('-');
}

// Only days that exist. Far-off years are typing mistakes.
function isDay(val) {
  if (typeof val !== 'string' || !/^(19|2[01])\d\d-\d\d-\d\d$/.test(val)) {
    return false;
  }
  const ms = Date.parse(val);
  return Number.isFinite(ms) && utcDay(ms) === val;
}

// Same day N months on; the last day of the month when that day doesn't exist.
function addMonths(day, months) {
  const [year, month, date] = day.split('-').map(Number);
  const lastDate = new Date(Date.UTC(year, month + months, 0)).getUTCDate();
  return utcDay(Date.UTC(year, month - 1 + months, Math.min(date, lastDate)));
}

const daysBetween = (from, to) => (Date.parse(to) - Date.parse(from)) / DAY_MS;

module.exports = { DAY_MS, addMonths, dayOf, daysBetween, isDay };
