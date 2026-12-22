// Pure helpers for turning stored values into words and numbers people read.

export const HOUR = 3600;
const DAY = 24 * HOUR;

const KNOWN_NAMES = { port: 'Port', starboard: 'Starboard', main: 'Main' };

// "port" -> "Port", "0" -> "Engine 0", "genSet_1" -> "Gen set 1"
export function engineName(engine) {
  if (engine.name) return engine.name;
  const id = String(engine.id || '');
  if (KNOWN_NAMES[id]) return KNOWN_NAMES[id];
  if (/^\d+$/.test(id)) return `Engine ${id}`;
  const words = id
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Engine';
}

// Port on the left, starboard on the right, like looking forward on the boat.
export function byPosition(a, b) {
  const rank = { port: -1, starboard: 1 };
  return (rank[a.id] || 0) - (rank[b.id] || 0);
}

// Hour meters never round up: 99.99 h still reads 99.9.
export function toTenths(seconds) {
  return Math.floor((Math.max(0, Number(seconds) || 0) / HOUR) * 10 + 1e-6);
}

// Digits for the meter: { padding: '00', whole: '42', tenth: '7' }
export function meterDigits(seconds, minDigits = 5) {
  const tenths = toTenths(seconds);
  const whole = String(Math.floor(tenths / 10));
  return {
    padding: '0'.repeat(Math.max(0, minDigits - whole.length)),
    whole,
    tenth: String(tenths % 10),
  };
}

// "4 213 h 21 min", digits grouped the way the reader's locale does it.
export function duration(seconds, locale) {
  const minutes = Math.floor(Math.max(0, Number(seconds) || 0) / 60);
  const h = new Intl.NumberFormat(locale).format(Math.floor(minutes / 60));
  return `${h} h ${minutes % 60} min`;
}

// "just now", "3 hours ago", "2 days ago"
// Always English, like the rest of the page's words.
export function ago(iso, now = Date.now()) {
  const seconds = (now - Date.parse(iso)) / 1000;
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 90) return 'just now';
  const units = [
    ['minute', 60, HOUR],
    ['hour', HOUR, DAY],
    ['day', DAY, 60 * DAY],
    ['month', 30.44 * DAY, 730 * DAY],
    ['year', 365.25 * DAY, Infinity],
  ];
  const [unit, size] = units.find(([, , limit]) => seconds < limit);
  return new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(
    -Math.round(seconds / size),
    unit,
  );
}

// Reads what a person types as hours: "4213.5", "4213,5" or "4213:30".
// Returns seconds, or null when it isn't a duration.
export function parseHours(text) {
  const value = String(text).replace(/[\s\u00a0\u202f']/g, '');
  const clock = value.match(/^(\d{1,7}):([0-5]\d)$/);
  if (clock) return Number(clock[1]) * HOUR + Number(clock[2]) * 60;
  if (!/^\d{1,7}(?:[.,]\d{1,4})?$/.test(value)) return null;
  return Math.round(Number(value.replace(',', '.')) * HOUR);
}

// The value shown in an edit field; two decimals is about half a minute.
export function editableHours(seconds) {
  return String(Math.round(((Number(seconds) || 0) / HOUR) * 100) / 100);
}
