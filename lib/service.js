// Service reminders: when is each job due, by running hours, by date, or both?

const { randomBytes } = require('crypto');

const HOUR = 3600;
const MINUTE = 60;
const MAX_SERVICES = 20;
// How long the web app offers to undo a trip reset or a finished job.
const UNDO_MS = 24 * HOUR * 1000;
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

// Far-off years are typing mistakes, and adding months to them could fail.
const isDate = (val) => {
  const year = typeof val === 'string' ? new Date(val).getUTCFullYear() : NaN;
  return year >= 1900 && year < 2200;
};

// Same day N months on; the last day of the month when that day doesn't exist.
function addMonths(iso, months) {
  const date = new Date(iso);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
  ).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.toISOString();
}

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
  const { runTime = engine.runTime, date = new Date(now).toISOString() } =
    body || {};
  // Below zero is possible: the total was corrected to less than what the
  // engine has run since the job was done. Above the total is not, give or take
  // rounding: correcting the total later would move the reminder with it.
  if (!Number.isFinite(runTime) || runTime > engine.runTime + MINUTE) {
    return null;
  }
  if (!isDate(date)) return null;
  return { doneRunTime: runTime, doneAt: new Date(date).toISOString() };
}

const newId = () => randomBytes(8).toString('hex');

// Starts the interval that runs from `done`. Like a trip it has an id, which the
// request that ends it must name. `lastDone` is the interval that ended, for undo.
const newInterval = (done, lastDone = null) => ({
  ...done,
  doneId: newId(),
  lastDone,
});

const isDone = (val) =>
  !!val && Number.isFinite(val.doneRunTime) && isDate(val.doneAt);

function loadInterval(item) {
  const { doneRunTime, doneAt, doneId, lastDone } = item;
  const interval = newInterval({ doneRunTime, doneAt });
  if (typeof doneId === 'string' && doneId) interval.doneId = doneId;
  if (isDone(lastDone) && typeof lastDone.id === 'string') {
    interval.lastDone = {
      id: lastDone.id,
      doneRunTime: lastDone.doneRunTime,
      doneAt: lastDone.doneAt,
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

// Correcting an engine's total isn't running time: move the reminders with it.
function shiftServices(services, seconds) {
  return services.map((service) => ({
    ...service,
    doneRunTime: service.doneRunTime + seconds,
    lastDone: service.lastDone && {
      ...service.lastDone,
      doneRunTime: service.lastDone.doneRunTime + seconds,
    },
  }));
}

// Adds what is worked out from the engine's hours and today's date.
function describeService(service, runTime, now) {
  let remaining = null;
  let dueAt = null;
  let progress = 0;
  let due = false;
  if (service.everyHours !== null) {
    const interval = service.everyHours * HOUR;
    remaining = service.doneRunTime + interval - runTime;
    progress = 1 - remaining / interval;
    due = remaining <= 0;
  }
  if (service.everyMonths !== null) {
    dueAt = addMonths(service.doneAt, service.everyMonths);
    const start = Date.parse(service.doneAt);
    const end = Date.parse(dueAt);
    progress = Math.max(progress, (now - start) / (end - start));
    due = due || now >= end;
  }
  let state = 'ok';
  if (due) state = 'due';
  else if (progress >= SOON_FROM) state = 'soon';
  const { lastDone, ...shown } = service;
  return {
    ...shown,
    // The interval that somebody just marked as done, so it can be taken back.
    lastDone:
      lastDone && now - Date.parse(service.doneAt) < UNDO_MS
        ? { id: lastDone.id, doneAt: lastDone.doneAt }
        : null,
    remaining,
    dueAt,
    progress: Math.min(1, Math.max(0, progress)),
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
