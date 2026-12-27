// Service reminders: when is each job due, by running hours, by date, or both?

const { randomBytes } = require('crypto');
const { DAY_MS, addMonths, dayOf, daysBetween, isDay } = require('./dates');

const HOUR = 3600;
const MINUTE = 60;
const MAX_SERVICES = 20;
// How long a trip reset or a finished job can be undone.
const UNDO_MS = DAY_MS;
// Far beyond any engine, and small enough to calculate with.
const MAX_RUN_TIME = 1e12;
const MAX_NAME_LENGTH = 40;
// A reminder turns to "soon" for the last tenth of its interval.
const SOON_FROM = 0.9;

function cleanName(val, maxLength = MAX_NAME_LENGTH) {
  if (typeof val !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const name = val.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return name ? name.slice(0, maxLength).trim() : undefined;
}

const isInterval = (val, max) =>
  typeof val === 'number' && Number.isFinite(val) && val > 0 && val <= max;

// Validates the parts of a reminder that people edit. Returns null if invalid.
function parseDefinition(body) {
  if (!body || typeof body !== 'object') return null;
  const name = cleanName(body.name);
  const everyHours = body.everyHours === undefined ? null : body.everyHours;
  const everyMonths = body.everyMonths === undefined ? null : body.everyMonths;
  if (
    !name ||
    (everyHours === null && everyMonths === null) ||
    (everyHours !== null && !isInterval(everyHours, 100000)) ||
    (everyMonths !== null &&
      !(isInterval(everyMonths, 600) && Number.isInteger(everyMonths)))
  ) {
    return null;
  }
  return { name, everyHours, everyMonths };
}

// When a job was last done; anything left out means "now". Returns null if invalid.
function parseDone(body, engine, now) {
  if (body && (typeof body !== 'object' || Array.isArray(body))) return null;
  const { runTime = engine.runTime, date = dayOf(new Date(now)) } = body || {};
  // Below zero is possible: the total was corrected to less than what the
  // engine has run since the job was done. Above the total is not, give or take
  // rounding: correcting the total later would move the reminder with it.
  if (
    !Number.isFinite(runTime) ||
    runTime < -MAX_RUN_TIME ||
    runTime > engine.runTime + MINUTE
  ) {
    return null;
  }
  // It may already be tomorrow where the person is.
  if (!isDay(date) || daysBetween(dayOf(new Date(now)), date) > 1) return null;
  return { doneRunTime: runTime, doneOn: date };
}

const newId = () => randomBytes(8).toString('hex');

// Starts the interval that runs from `done`. Like a trip it has an id, which the
// request that ends it must name. `lastDone` is the interval that ended, with its
// id and `endedAt`, for undo.
const newInterval = (done, lastDone = null) => ({
  ...done,
  doneId: newId(),
  lastDone,
});

const isDone = (val) =>
  !!val && Number.isFinite(val.doneRunTime) && isDay(val.doneOn);

function loadInterval(item) {
  const { doneRunTime, doneOn, doneId, lastDone } = item;
  const interval = newInterval({ doneRunTime, doneOn });
  if (typeof doneId === 'string' && doneId) interval.doneId = doneId;
  if (
    isDone(lastDone) &&
    typeof lastDone.id === 'string' &&
    Number.isFinite(Date.parse(lastDone.endedAt))
  ) {
    interval.lastDone = {
      id: lastDone.id,
      doneRunTime: lastDone.doneRunTime,
      doneOn: lastDone.doneOn,
      endedAt: lastDone.endedAt,
    };
  }
  return interval;
}

// A readable id that stays the same when the reminder is renamed.
function createId(name, services) {
  const base =
    name
      .normalize('NFD')
      .toLowerCase()
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'service';
  const taken = new Set(services.map((service) => service.id));
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

function loadServices(stored) {
  if (!Array.isArray(stored)) return [];
  const services = [];
  stored.slice(0, MAX_SERVICES).forEach((item) => {
    const definition = parseDefinition(item);
    const valid =
      definition &&
      typeof item.id === 'string' &&
      /^[a-z0-9-]+$/.test(item.id) &&
      !services.some((service) => service.id === item.id) &&
      isDone(item);
    if (valid) {
      services.push({
        id: item.id,
        ...definition,
        ...loadInterval(item),
      });
    }
  });
  return services;
}

// A job can't have been done at more hours than the engine has, give or take
// rounding. Then the engine's total was lost, and it is the reminder that is right.
const isAhead = (done, runTime) => done.doneRunTime > runTime + MINUTE;

// Correcting an engine's total isn't running time: move the reminders with it,
// except those that show that the total was lost.
function shiftServices(services, from, to) {
  const shift = (done) =>
    done && !isAhead(done, from)
      ? { ...done, doneRunTime: done.doneRunTime + (to - from) }
      : done;
  return services.map((service) => ({
    ...shift(service),
    lastDone: shift(service.lastDone),
  }));
}

// Adds what is worked out from the engine's hours and today's date.
function describeService(service, runTime, now) {
  let remaining = null;
  let dueOn = null;
  let progress = 0;
  let due = false;
  if (service.everyHours !== null) {
    const interval = service.everyHours * HOUR;
    // Without the right total it can't be told: rather too early than too late.
    remaining = isAhead(service, runTime)
      ? 0
      : service.doneRunTime + interval - runTime;
    progress = 1 - remaining / interval;
    due = remaining <= 0;
  }
  if (service.everyMonths !== null) {
    const today = dayOf(new Date(now));
    dueOn = addMonths(service.doneOn, service.everyMonths);
    progress = Math.max(
      progress,
      daysBetween(service.doneOn, today) / daysBetween(service.doneOn, dueOn),
    );
    due = due || today >= dueOn;
  }
  let state = 'ok';
  if (due) state = 'due';
  else if (progress >= SOON_FROM) state = 'soon';
  const { lastDone, ...shown } = service;
  return {
    ...shown,
    // The interval that somebody just marked as done, so it can be taken back.
    lastDone:
      lastDone && now - Date.parse(lastDone.endedAt) < UNDO_MS
        ? { id: lastDone.id, doneOn: lastDone.doneOn }
        : null,
    remaining,
    dueOn,
    // The share of the interval that is used: above 1 when overdue.
    progress: Math.max(0, progress),
    state,
  };
}

module.exports = {
  MAX_SERVICES,
  UNDO_MS,
  cleanName,
  createId,
  describeService,
  loadServices,
  newId,
  newInterval,
  parseDefinition,
  parseDone,
  shiftServices,
};
