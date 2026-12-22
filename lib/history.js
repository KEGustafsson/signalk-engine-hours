// Running time per calendar day, a log of service and corrections, and how much
// the engine is normally used.

const { DAY_MS, dayOf, daysBetween, isDay } = require('./dates');

const MAX_DAYS = 5 * 366;
const MAX_LOG = 500;
// The pace looks at one quarter, and needs two weeks before it says anything.
const PACE_DAYS = 90;
const MIN_PACE_DAYS = 14;
const MIN_PACE_SECONDS = 3600;
// Many boat computers start in 1970 until they get the time from the network or
// GPS. Hours from before that have no known day; the engine's total has them.
const CLOCK_IS_SET = Date.UTC(2020, 0, 1);

function newest(days) {
  return Object.fromEntries(
    Object.entries(days)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .slice(-MAX_DAYS),
  );
}

// Adds running time to the day it ended on. Changes `days` in place.
function addRunTime(days, iso, seconds) {
  if (!(seconds > 0) || !(Date.parse(iso) >= CLOCK_IS_SET)) return;
  const day = dayOf(new Date(iso));
  if (!(day in days)) {
    Object.keys(days)
      .sort()
      .slice(0, Math.max(0, Object.keys(days).length + 1 - MAX_DAYS))
      .forEach((old) => delete days[old]);
    days[day] = 0;
  }
  days[day] += seconds;
}

function loadDays(stored) {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  return newest(
    Object.fromEntries(
      Object.entries(stored).filter(
        ([day, seconds]) =>
          isDay(day) && Number.isFinite(seconds) && seconds > 0,
      ),
    ),
  );
}

function loadLog(stored) {
  if (!Array.isArray(stored)) return [];
  return stored
    .filter(
      (entry) =>
        entry &&
        isDay(entry.date) &&
        typeof entry.text === 'string' &&
        Number.isFinite(entry.runTime),
    )
    .slice(-MAX_LOG)
    .map(({ date, runTime, text, service }) => ({
      date,
      runTime,
      text: text.slice(0, 200),
      ...(typeof service === 'string' ? { service } : {}),
    }));
}

function addLog(log, entry) {
  return [...log, entry].slice(-MAX_LOG);
}

// The running time per day of two entries of one engine.
function joinDays(...parts) {
  const days = {};
  parts.flatMap(Object.entries).forEach(([day, seconds]) => {
    days[day] = (days[day] || 0) + seconds;
  });
  return newest(days);
}

// The logs of two entries of one engine, oldest first.
function joinLogs(...logs) {
  return logs
    .flat()
    .sort((a, b) => Number(a.date > b.date) - Number(a.date < b.date))
    .slice(-MAX_LOG);
}

// Notes a new total, unless it reads the same: scripts may send it back as it was.
function logCorrection(log, from, to, now) {
  const hours = (seconds) => (seconds / 3600).toFixed(1);
  if (hours(from) === hours(to)) return log;
  return addLog(log, {
    date: dayOf(new Date(now)),
    runTime: to,
    text: `Total corrected from ${hours(from)} h`,
  });
}

// Records when a job was done. `how` is 'add' for newly done, 'correct' to change
// the entry for the last time it was done, or 'undo' to drop that entry.
function logDone(log, service, done, how) {
  const entry = {
    date: done.doneOn,
    runTime: Math.max(0, done.doneRunTime),
    text: service.name,
    service: service.id,
  };
  if (how === 'add') return addLog(log, entry);
  const last = log.findLastIndex(
    (item) => item.service === service.id && item.date === service.doneOn,
  );
  if (last < 0) return log;
  const changed = [...log];
  changed.splice(last, 1, ...(how === 'undo' ? [] : [entry]));
  return changed;
}

// Average running seconds per day lately, or null when it's too early to tell.
function pace(days, now) {
  const recorded = Object.keys(days).sort();
  if (!recorded.length) return null;
  const today = dayOf(new Date(now));
  const span = Math.min(PACE_DAYS, daysBetween(recorded[0], today) + 1);
  if (span < MIN_PACE_DAYS) return null;
  const total = recorded
    .filter((day) => day <= today && daysBetween(day, today) < span)
    .reduce((sum, day) => sum + days[day], 0);
  return total >= MIN_PACE_SECONDS ? total / span : null;
}

// The day `seconds` more of running time is reached, at the given pace.
function forecast(seconds, secondsPerDay, now) {
  if (seconds === null || seconds <= 0 || !secondsPerDay) return null;
  const at = now + (seconds / secondsPerDay) * DAY_MS;
  // Years ahead is a guess, not a forecast.
  return at - now <= 730 * DAY_MS ? dayOf(new Date(at)) : null;
}

module.exports = {
  addRunTime,
  forecast,
  joinDays,
  joinLogs,
  loadDays,
  loadLog,
  logCorrection,
  logDone,
  pace,
};
