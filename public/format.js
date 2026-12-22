// Pure helpers for turning stored values into words and numbers people read.

export const HOUR = 3600;
const DAY = 24 * HOUR;

// "port" -> "Port", "0" -> "Engine 0", "genSet_1" -> "Gen set 1"
export function engineName(engine) {
  if (engine.name) return engine.name;
  const id = String(engine.id || '');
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
  const rank = ({ id }) => Number(id === 'starboard') - Number(id === 'port');
  return rank(a) - rank(b);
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

// The same for when a job was last done. That can be below zero, after the total
// was corrected to less than the engine has run since.
export function parseDoneHours(text) {
  const [, minus, rest] = String(text).match(/^\s*(-?)(.*)$/s);
  const seconds = parseHours(rest);
  return minus && seconds !== null ? -seconds : seconds;
}

// The value shown in an edit field; two decimals is about half a minute.
export function editableHours(seconds) {
  return String(Math.round(((Number(seconds) || 0) / HOUR) * 100) / 100);
}

// Rounds to the unit people plan in: "5 days", "3 weeks", "4 months".
function calendarSpan(days) {
  let [count, unit] = [Math.round(days / 30.44), 'month'];
  if (days < 14) [count, unit] = [days, 'day'];
  else if (days < 60) [count, unit] = [Math.round(days / 7), 'week'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

function hourSpan(seconds) {
  const hours = seconds / HOUR;
  // Under ten hours the tenths matter, like on the meter.
  const shown = hours < 10 ? Math.floor(hours * 10) / 10 : Math.floor(hours);
  return `${new Intl.NumberFormat().format(shown)} h`;
}

// "14 Mar", or "14 Mar 2028" when it isn't this year.
export function shortDate(day, today) {
  const thisYear = day.slice(0, 4) === today.slice(0, 4);
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(thisYear ? {} : { year: 'numeric' }),
  }).format(new Date(`${day}T12:00:00`));
}

// "In 40 h, around 14 Mar", "In 40 h or 3 months", "Overdue by 12 h". `today` is
// the boat's day.
export function serviceWhen(service, today) {
  const left = service.remaining;
  const daysLeft = service.dueOn
    ? Math.round((Date.parse(service.dueOn) - Date.parse(today)) / 86400000)
    : null;
  if (service.state === 'due') {
    const over = [];
    if (left !== null && left <= -HOUR / 10) over.push(hourSpan(-left));
    if (daysLeft !== null && daysLeft < 0) over.push(calendarSpan(-daysLeft));
    return over.length ? `Overdue by ${over.join(' and ')}` : 'Due now';
  }
  const timeLeft = daysLeft === null ? null : calendarSpan(daysLeft);
  if (service.expectedOn) {
    // The engine's recent pace turns the hours left into a date.
    return timeLeft && service.dueOn < service.expectedOn
      ? `In ${timeLeft}, ${hourSpan(left)} left`
      : `In ${hourSpan(left)}, around ${shortDate(service.expectedOn, today)}`;
  }
  const spans = [];
  if (left !== null) spans.push(hourSpan(left));
  if (timeLeft) spans.push(timeLeft);
  return `In ${spans.join(' or ')}`;
}

// Most urgent first.
export function byUrgency(a, b) {
  const rank = { due: 0, soon: 1, ok: 2 };
  return rank[a.state] - rank[b.state] || b.progress - a.progress;
}

// Reads an optional whole or decimal interval. '' -> null, nonsense -> NaN.
export function parseInterval(text) {
  const value = String(text).trim().replace(',', '.');
  if (!value) return null;
  return /^\d+(\.\d+)?$/.test(value) && Number(value) > 0 ? Number(value) : NaN;
}

const sum = (values) => values.reduce((total, value) => total + value, 0);

// What the history view shows, from running seconds per day.
export function summarize(days, today) {
  const entries = Object.entries(days).sort(([a], [b]) => (a < b ? -1 : 1));
  const total = (matches) =>
    sum(entries.filter(([day]) => matches(day)).map(([, seconds]) => seconds));
  const label = new Intl.DateTimeFormat('en-GB', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const isoDay = (date) => date.toISOString().slice(0, 10);
  const [year, thisMonth] = today.split('-').map(Number);
  const months = [];
  for (let i = 0; i < 12; i += 1) {
    const month = new Date(Date.UTC(year, thisMonth - 1 - i, 1));
    const key = isoDay(month).slice(0, 7);
    months.push({
      label: label.format(month),
      seconds: total((day) => day.startsWith(key)),
    });
  }
  // Leave out the months before anything was recorded.
  const oldest = months.reduce((last, m, i) => (m.seconds > 0 ? i : last), 0);
  const monthAgo = isoDay(new Date(Date.parse(today) - 29 * 86400000));
  return {
    first: entries.length ? entries[0][0] : null,
    last30: total((day) => day >= monthAgo),
    thisYear: total((day) => day.startsWith(`${year}-`)),
    months: months.slice(0, oldest + 1),
  };
}

// One row per running day and per log entry, oldest first. Where decimals are
// written with a comma, spreadsheets expect semicolons between the columns.
export function toCsv({ days, log }, decimal = (1.5).toLocaleString()[1]) {
  const comma = decimal === ',';
  const separator = comma ? ';' : ',';
  const hours = (seconds) => {
    const text = (seconds / HOUR).toFixed(2);
    return comma ? text.replace('.', ',') : text;
  };
  const cell = (value) => {
    let text = String(value);
    // Keep spreadsheets from running a name like "=1+1" as a formula.
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /["\r\n]/.test(text) || text.includes(separator)
      ? `"${text.replace(/"/g, '""')}"`
      : text;
  };
  const rows = [
    ...Object.entries(days).map(([day, seconds]) => [
      day,
      'Running',
      hours(seconds),
      '',
    ]),
    ...log.map((entry) => [entry.date, entry.text, '', hours(entry.runTime)]),
  ].sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
  return [['Date', 'Event', 'Hours run', 'Engine total'], ...rows]
    .map((row) => `${row.map(cell).join(separator)}\r\n`)
    .join('');
}
