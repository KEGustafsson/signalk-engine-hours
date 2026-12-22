import {
  addService,
  getAccess,
  getEngines,
  getHistory,
  markServiceDone,
  removeEngine,
  removeService,
  resetTripHours,
  restoreService,
  undoServiceDone,
  undoTripReset,
  updateEngine,
  updateService,
} from './api.js';
import {
  ago,
  byPosition,
  byUrgency,
  duration,
  editableHours,
  engineName,
  meterDigits,
  parseDoneHours,
  parseHours,
  parseInterval,
  serviceWhen,
  shortDate,
  summarize,
  toCsv,
} from './format.js';

const REFRESH_MS = 5000;
const UNDO_MS = 10000;
const MESSAGE_MS = 5000;
const PLUGIN_SETTINGS =
  '/admin/#/serverConfiguration/plugins/signalk-engine-hours';

const $ = (id) => document.getElementById(id);
const cards = new Map(); // engine path -> { root, parts, engine }
let access = { signedIn: true, trip: true, admin: true };
let accessIsStale = true; // look it up again on the next successful load
let boatMode = null;
let today = ''; // on the boat, which may be in another time zone
const busy = new Set(); // reset, done and undo actions under way
let refreshTimer = null;
let latestRequest = 0;

/* ---------- Display (light, dark, red) ---------- */

const systemDark = window.matchMedia('(prefers-color-scheme: dark)');

function applyDisplay() {
  let display = $('display').value;
  if (display === 'auto') {
    // Follow the boat's own night mode when it has one, else this device.
    if (boatMode === 'night') display = 'red';
    else if (boatMode === 'day') display = 'light';
    else display = systemDark.matches ? 'dark' : 'light';
  }
  document.documentElement.dataset.display = display;
}

function setUpDisplay() {
  try {
    const saved = localStorage.getItem('engine-hours-display');
    if (saved) $('display').value = saved;
  } catch {
    // Storage can be blocked; the choice then lasts until the page closes.
  }
  if (!$('display').value) $('display').value = 'auto';
  $('display').addEventListener('change', () => {
    try {
      localStorage.setItem('engine-hours-display', $('display').value);
    } catch {
      // As above.
    }
    applyDisplay();
  });
  systemDark.addEventListener('change', applyDisplay);
  applyDisplay();
}

/* ---------- Messages ---------- */

// Shows a full-width notice: a title, an explanation and optional links.
function showNotice(title, text, links = []) {
  const heading = document.createElement('h2');
  heading.textContent = title;
  const paragraph = document.createElement('p');
  paragraph.textContent = text;
  const actions = links.map(([label, href]) => {
    const link = document.createElement('a');
    link.className = 'button';
    link.href = href;
    link.textContent = label;
    return link;
  });
  $('notice').replaceChildren(heading, paragraph, ...actions);
  $('notice').hidden = false;
}

let toastTimer = null;
let undoAction = null;

function hideToast() {
  clearTimeout(toastTimer);
  $('toast').hidden = true;
  undoAction = null;
}

function showToast(text, undo = null) {
  clearTimeout(toastTimer);
  undoAction = undo;
  $('toast-text').textContent = text;
  $('toast-undo').hidden = !undo;
  $('toast').hidden = false;
  toastTimer = setTimeout(hideToast, undo ? UNDO_MS : MESSAGE_MS);
}

/* ---------- Engine cards ---------- */

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function createCard(path) {
  const root = $('engine-template').content.firstElementChild.cloneNode(true);
  const part = (name) => root.querySelector(`[data-${name}]`);
  const card = {
    root,
    rows: new Map(), // service id -> row element
    engine: null,
    parts: Object.fromEntries(
      [
        'name',
        'state',
        'meter',
        'padding',
        'whole',
        'tenth',
        'exact',
        'trip',
        'undo',
        'reset',
        'last',
        'history',
        'edit',
        'add',
        'none',
        'services',
        'unsent',
        'reminders',
        'unremove',
      ].map((name) => [name, part(name)]),
    ),
  };
  card.parts.reset.addEventListener('click', () => resetTrip(card.engine));
  card.parts.undo.addEventListener('click', () => {
    const { lastTrip } = card.engine;
    runUndo(path, () => undoReset(path, lastTrip.id));
  });
  card.parts.edit.addEventListener('click', () => openEditor(card.engine));
  card.parts.unremove.addEventListener('click', () => {
    const { engine } = card;
    runUndo(unremoveKey(path), () =>
      putBack(engine, engine.removedService, engine.removedService.removalId),
    );
  });
  card.parts.history.addEventListener('click', () => openHistory(card.engine));
  card.parts.add.addEventListener('click', () =>
    openServiceEditor(card.engine),
  );
  cards.set(path, card);
  return card;
}

function updateButtons({ engine, parts, rows }) {
  parts.reset.disabled = engine.runTimeTrip === 0 || busy.has(engine.path);
  parts.undo.disabled = busy.has(engine.path);
  parts.unremove.disabled = busy.has(unremoveKey(engine.path));
  rows.forEach((row, id) => {
    row
      .querySelectorAll('[data-service-done], [data-service-undo]')
      .forEach((button) => {
        button.disabled = busy.has(`${engine.path} ${id}`);
      });
  });
}

// A second tap while the server works on the first must not count. `key` stands
// for what is changed: an engine's trip or one of its reminders.
function setBusy(key, value) {
  if (value) busy.add(key);
  else busy.delete(key);
  cards.forEach(updateButtons);
}

function createServiceRow(card, id) {
  const row = $('service-template').content.firstElementChild.cloneNode(true);
  const current = () => card.engine.services.find((item) => item.id === id);
  row
    .querySelector('[data-service-done]')
    .addEventListener('click', () => markDone(card.engine, current()));
  row.querySelector('[data-service-undo]').addEventListener('click', () => {
    const service = current();
    const { path } = card.engine;
    runUndo(`${path} ${id}`, () =>
      undoDone(card.engine, service, service.lastDone.id),
    );
  });
  row
    .querySelector('[data-service-edit]')
    .addEventListener('click', () => openServiceEditor(card.engine, current()));
  card.rows.set(id, row);
  return row;
}

function renderServices(card, engine, label) {
  const services = [...engine.services].sort(byUrgency);
  const list = card.parts.services;
  card.rows.forEach((row, id) => {
    if (services.some((service) => service.id === id)) return;
    row.remove();
    card.rows.delete(id);
  });
  services.forEach((service, index) => {
    const row = card.rows.get(service.id) || createServiceRow(card, service.id);
    const part = (name) => row.querySelector(`[data-service-${name}]`);
    row.dataset.state = service.state;
    setText(part('name'), service.name);
    setText(part('when'), serviceWhen(service, today));
    part('progress').value = service.progress;
    part('progress').setAttribute('aria-label', 'Interval used');
    part('done').hidden = !access.trip;
    part('done').setAttribute('aria-label', `${service.name} done on ${label}`);
    part('undo').hidden = !access.trip || !service.lastDone;
    part('undo').setAttribute(
      'aria-label',
      `Undo done: ${service.name} on ${label}`,
    );
    part('edit').hidden = !access.admin;
    part('edit').setAttribute('aria-label', `Edit ${service.name} on ${label}`);
    if (list.children[index] !== row) {
      list.insertBefore(row, list.children[index] || null);
    }
  });
  const { removedService } = engine;
  const { unremove } = card.parts;
  unremove.hidden = !access.admin || !removedService;
  if (removedService) {
    setText(unremove, `Undo removal of ${removedService.name}`);
    unremove.setAttribute(
      'aria-label',
      `Undo removal of ${removedService.name} on ${label}`,
    );
  }
  list.hidden = !services.length;
  card.parts.none.hidden = services.length > 0;
  card.parts.add.hidden = !access.admin;
  card.parts.add.setAttribute(
    'aria-label',
    `Add service reminder for ${label}`,
  );
}

function renderCard(engine, label) {
  const card = cards.get(engine.path) || createCard(engine.path);
  const { parts } = card;
  card.engine = engine;

  setText(parts.name, label);
  setText(parts.state, engine.running ? 'Running' : 'Stopped');
  card.root.classList.toggle('running', engine.running);

  const digits = meterDigits(engine.runTime);
  setText(parts.padding, digits.padding);
  setText(parts.whole, digits.whole);
  setText(parts.tenth, digits.tenth);
  parts.meter.setAttribute(
    'aria-label',
    `Hour meter: ${digits.whole}.${digits.tenth} hours`,
  );
  setText(parts.exact, duration(engine.runTime));
  setText(parts.trip, duration(engine.runTimeTrip));

  let last = 'Hasn’t run since logging began';
  if (engine.running) last = 'Counting now';
  else if (engine.lastRun) last = `Last ran ${ago(engine.lastRun)}`;
  setText(parts.last, last);

  parts.unsent.hidden = engine.publishes;
  parts.reminders.hidden = !engine.publishes;
  parts.history.hidden = !engine.publishes;

  const { lastTrip } = engine;
  parts.undo.hidden = !access.trip || !lastTrip;
  if (lastTrip) {
    setText(parts.undo, `Undo reset of ${duration(lastTrip.runTime)}`);
  }
  parts.reset.hidden = !access.trip;
  updateButtons(card);
  parts.reset.setAttribute('aria-label', `Reset trip hours for ${label}`);
  parts.history.setAttribute('aria-label', `History of ${label}`);
  parts.edit.hidden = !access.admin;
  parts.edit.setAttribute('aria-label', `Edit ${label}`);
  renderServices(card, engine, label);
  return card.root;
}

function render(engines) {
  const sorted = [...engines].sort(byPosition);
  const names = sorted.map(engineName);
  const container = $('engines');
  const due = engines
    .flatMap((engine) => engine.services)
    .filter((service) => service.state === 'due').length;
  document.title = due ? `(${due}) Engine Hours` : 'Engine Hours';
  cards.forEach((card, path) => {
    if (engines.some((engine) => engine.path === path)) return;
    card.root.remove();
    cards.delete(path);
  });
  sorted.forEach((engine, index) => {
    // Two engines with one name: add the data source so they can be told apart.
    const twin = names.filter((name) => name === names[index]).length > 1;
    const source = engine.path.split('.').slice(1).join('.');
    const label = twin ? `${names[index]} (${source})` : names[index];
    const root = renderCard(engine, label);
    if (container.children[index] !== root) {
      container.insertBefore(root, container.children[index] || null);
    }
  });
}

/* ---------- Loading ---------- */

function setLink(state, text) {
  $('link').dataset.state = state;
  setText($('link'), text);
}

async function explain(error, isCurrent) {
  accessIsStale = true;
  if (error.kind === 'offline' || error.kind === 'server') {
    setLink('lost', 'No connection');
    showNotice(
      error.message,
      cards.size
        ? 'These are the last known hours. Trying again every few seconds.'
        : 'Trying again every few seconds. Check that this device is on the boat’s network.',
    );
    return;
  }
  setLink('lost', 'Not available');
  $('engines').replaceChildren();
  cards.clear();
  if (error.kind === 'denied') {
    const latestAccess = await getAccess();
    if (!isCurrent()) return;
    access = latestAccess;
    if (access.signedIn) {
      showNotice(
        'This account can’t see engine hours',
        'Ask whoever manages the boat’s Signal K server to give your account access, or to update the server.',
      );
    } else {
      showNotice(
        'Sign in to see engine hours',
        'Use your account on the boat’s Signal K server, then come back to this page.',
        [['Sign in', '/admin/#/login']],
      );
    }
    return;
  }
  showNotice(
    'Engine hours logging is off',
    'Turn on the SignalK Engine Hours plugin and hours will appear here.',
    [['Open plugin settings', PLUGIN_SETTINGS]],
  );
}

async function refresh() {
  clearTimeout(refreshTimer);
  latestRequest += 1;
  const request = latestRequest;
  const isCurrent = () => request === latestRequest;
  try {
    const data = await getEngines();
    const latestAccess = accessIsStale ? await getAccess() : access;
    // A newer request, or a change made meanwhile, makes this answer outdated.
    if (!isCurrent()) return;
    access = latestAccess;
    accessIsStale = false;
    $('sign-in').hidden = access.signedIn;
    boatMode = data.mode;
    today = data.today;
    applyDisplay();
    render(data.engines);
    setLink('live', 'Live');
    if (data.engines.length) {
      $('notice').hidden = true;
    } else {
      showNotice(
        'Start an engine to begin',
        `Each engine appears here by itself the first time it reports ${data.monitorPath}. If nothing shows up with the engine running, check that the data reaches the server.`,
        [
          ['See incoming data', '/admin/#/databrowser'],
          ['Open plugin settings', PLUGIN_SETTINGS],
        ],
      );
    }
  } catch (error) {
    if (!isCurrent()) return;
    await explain(error, isCurrent);
  }
  if (isCurrent() && !document.hidden) {
    refreshTimer = setTimeout(refresh, REFRESH_MS);
  }
}

/* ---------- Actions ---------- */

// The same engine can be stored twice: by its speed and by its state.
const isTwinOf = (engine) => (card) =>
  card.engine.id === engine.id && card.engine.path !== engine.path;

const labelOf = (engine) => cards.get(engine.path)?.parts.name.textContent;

// Puts a trip back that was reset, on top of what was counted since.
const undoReset = async (path, tripId) =>
  (await undoTripReset(path, tripId)).undone
    ? 'Trip hours restored'
    : 'Nothing to undo. The trip was changed since.';

// The engine's reminders may have moved to its other entry since the page or the
// message with the Undo was made. Returns the entry that has them now.
async function ownerNow(engine, hasIt) {
  const { engines } = await getEngines();
  const moved = engines.find(
    (item) => item.id === engine.id && item.path !== engine.path && hasIt(item),
  );
  return moved || engine;
}

async function undoDone(engine, { id, name }, doneId) {
  const { path } = await ownerNow(engine, ({ services }) =>
    services.some((item) => item.id === id && item.lastDone?.id === doneId),
  );
  return (await undoServiceDone(path, id, doneId)).undone
    ? `${name} is back as it was`
    : `Nothing to undo. ${name} was changed since.`;
}

const unremoveKey = (path) => `${path} removed`;

async function putBack(engine, { id, name }, removalId) {
  const owner = await ownerNow(
    engine,
    ({ removedService }) => removedService?.removalId === removalId,
  );
  await restoreService(owner, id);
  return `${name} reminder restored`;
}

async function runUndo(key, undo) {
  if (busy.has(key)) return;
  setBusy(key, true);
  try {
    showToast(await undo());
  } catch (error) {
    showToast(`Couldn’t undo. ${error.message}.`);
  }
  setBusy(key, false);
  refresh();
}

$('toast-undo').addEventListener('click', () => {
  const undo = undoAction;
  hideToast();
  if (undo) undo();
});

// Resets a trip or marks a job done, and offers to undo it.
async function endWithUndo(key, { send, undo, done, check, failed }) {
  if (busy.has(key)) return;
  setBusy(key, true);
  try {
    await send();
    showToast(done, () => runUndo(key, undo));
  } catch (error) {
    showToast(
      error.kind === 'offline'
        ? // It may have worked. If so, the card shows that and offers to undo it.
          `No answer from the server. Check ${check} once it’s back.`
        : `${failed}. ${error.message}.`,
    );
  }
  setBusy(key, false);
  refresh();
}

function resetTrip({ path, tripId }) {
  const label = labelOf({ path });
  return endWithUndo(path, {
    send: () => resetTripHours(path, tripId),
    undo: () => undoReset(path, tripId),
    done: `${label} trip reset`,
    check: `the ${label} trip`,
    failed: 'Trip not reset',
  });
}

function markDone(engine, service) {
  const { path } = engine;
  const { id, name, doneId } = service;
  return endWithUndo(`${path} ${id}`, {
    send: () => markServiceDone(path, id, doneId),
    undo: () => undoDone(engine, service, doneId),
    done: `${name} done`,
    check: name,
    failed: 'Not saved',
  });
}

/* ---------- History ---------- */

function textElement(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

function listItem(...children) {
  const item = document.createElement('li');
  item.append(...children);
  return item;
}

const shortHours = (seconds) => `${(seconds / 3600).toFixed(1)} h`;

function monthRow(month, most) {
  const bar = document.createElement('progress');
  bar.max = most;
  bar.value = month.seconds;
  bar.setAttribute('aria-hidden', 'true');
  return listItem(
    textElement('span', month.label),
    bar,
    textElement('strong', shortHours(month.seconds)),
  );
}

async function openHistory(engine) {
  const label = labelOf(engine);
  let history;
  try {
    history = await getHistory(engine.path);
  } catch (error) {
    showToast(`Can’t show history. ${error.message}.`);
    return;
  }
  if ($('history').open) return; // tapped twice
  const use = summarize(history.days, today);
  $('history-title').textContent = `${label} history`;
  $('history-empty').hidden = !!use.first;
  $('history-use').hidden = !use.first;
  $('history-30').textContent = shortHours(use.last30);
  $('history-year').textContent = shortHours(use.thisYear);
  const most = Math.max(...use.months.map((month) => month.seconds), 1);
  $('history-months').replaceChildren(
    ...use.months.map((month) => monthRow(month, most)),
  );
  if (use.first) {
    $('history-since').textContent =
      `Recorded since ${shortDate(use.first, today)}.`;
  }

  // Latest first, also within a day.
  const log = [...history.log]
    .reverse()
    .sort((a, b) => Number(a.date < b.date) - Number(a.date > b.date));
  $('history-no-log').hidden = log.length > 0;
  $('history-log').replaceChildren(
    ...log.map((entry) =>
      listItem(
        textElement('strong', entry.text),
        textElement(
          'span',
          `${shortDate(entry.date, today)} at ${duration(entry.runTime)}`,
        ),
      ),
    ),
  );

  $('history-save').hidden = !use.first && !log.length;
  // The byte order mark makes Excel read names like "Öljy" correctly.
  $('history-save').href = URL.createObjectURL(
    new Blob(['\ufeff', toCsv(history)], { type: 'text/csv' }),
  );
  $('history-save').download = `${label} engine hours ${today}.csv`;
  $('history').showModal();
  $('history').scrollTop = 0;
}

$('history-close').addEventListener('click', () => $('history').close());
$('history').addEventListener('close', () =>
  URL.revokeObjectURL($('history-save').href),
);

/* ---------- Edit dialog ---------- */

// What each dialog is open for. An answer that arrives after its dialog was
// closed or reopened finds a different object here and leaves the dialog alone.
let editing = null; // { engine, label, initial }
let removing = null; // { engine, label }

// Everything in a dialog that sends or leads to another request.
function setPending(name, pending) {
  [$(`${name}-save`), $(`${name}-remove`)].forEach((button) => {
    if (button) button.disabled = pending;
  });
}

// Runs a dialog's request and shows how it went. The dialog's save button and
// error line are named after it.
async function submitDialog({ name, isOpen, send, done, failed }) {
  setPending(name, true);
  try {
    const answer = await send();
    if (isOpen()) $(name).close();
    if (typeof done === 'function') done(answer);
    else showToast(done);
    refresh();
  } catch (error) {
    let problem = `${failed}. ${error.message}.`;
    if (error.kind === 'offline') {
      problem = 'No answer from the server, so it may or may not have worked.';
    } else if (error.kind === 'changed' && isOpen()) {
      problem += ' Close this and open it again to see the latest.';
    }
    if (isOpen()) $(`${name}-error`).textContent = problem;
    else showToast(problem);
  } finally {
    if (isOpen()) setPending(name, false);
  }
}

const HOUR_FIELDS = [
  ['total', 'runTime'],
  ['trip', 'runTimeTrip'],
];

function showHint(field) {
  const input = $(`edit-${field}`);
  const seconds = parseHours(input.value);
  input.setAttribute('aria-invalid', String(seconds === null));
  $(`hint-${field}`).textContent =
    seconds === null
      ? 'Type hours, like 1250.5 or 1250:30'
      : `= ${duration(seconds)}`;
}

function openEditor(engine) {
  const label = labelOf(engine);
  const initial = {
    name: engine.name || '',
    total: editableHours(engine.runTime),
    trip: editableHours(engine.runTimeTrip),
  };
  editing = { engine, label, initial };
  $('editor-title').textContent = `Edit ${label}`;
  $('edit-name').placeholder = engineName({ id: engine.id });
  Object.entries(initial).forEach(([field, value]) => {
    $(`edit-${field}`).value = value;
  });
  HOUR_FIELDS.forEach(([field]) => showHint(field));
  $('editor-error').textContent = '';
  setPending('editor', false);
  $('editor').showModal();
}

HOUR_FIELDS.forEach(([field]) => {
  $(`edit-${field}`).addEventListener('input', () => showHint(field));
});
$('editor-cancel').addEventListener('click', () => $('editor').close());
$('editor').addEventListener('close', () => {
  if (!$('editor').open) editing = null;
});

$('editor').addEventListener('submit', async (event) => {
  event.preventDefault();
  const session = editing;
  const { engine, label, initial } = session;
  const changes = {};
  const name = $('edit-name').value.trim();
  if (name !== initial.name) changes.name = name || null;

  for (const [field, key] of HOUR_FIELDS) {
    const input = $(`edit-${field}`);
    // Only send what was changed: a running engine keeps counting meanwhile.
    if (input.value.trim() !== initial[field]) {
      const seconds = parseHours(input.value);
      if (seconds === null) {
        input.focus();
        return;
      }
      changes[key] = seconds;
    }
  }
  // The trip may have been reset on another device meanwhile.
  if ('runTimeTrip' in changes) changes.tripId = engine.tripId;
  if (!Object.keys(changes).length) {
    $('editor').close();
    return;
  }

  await submitDialog({
    name: 'editor',
    isOpen: () => editing === session,
    send: () => updateEngine(engine, changes),
    done: `${name || label} saved`,
    failed: 'Not saved',
  });
});

$('editor-remove').addEventListener('click', () => {
  const { engine, label } = editing;
  removing = { engine, label };
  $('editor').close();
  $('remover-title').textContent = `Remove ${label}?`;
  $('remover-text').textContent =
    `This erases its ${duration(engine.runTime)} and service history for good. If the engine reports again, it comes back starting from zero.`;
  // The other entry takes over when the way engines are detected is switched.
  if ([...cards.values()].some(isTwinOf(engine))) {
    $('remover-text').textContent +=
      ' Its other entry stays, and its hours are used if you change how the plugin detects engines.';
  }
  $('remover-error').textContent = '';
  setPending('remover', false);
  $('remover').showModal();
});
$('remover-cancel').addEventListener('click', () => $('remover').close());
$('remover').addEventListener('close', () => {
  if (!$('remover').open) removing = null;
});

$('remover').addEventListener('submit', async (event) => {
  event.preventDefault();
  const session = removing;
  await submitDialog({
    name: 'remover',
    isOpen: () => removing === session,
    send: () => removeEngine(session.engine),
    done: `${session.label} removed`,
    failed: 'Not removed',
  });
});

/* ---------- Service dialog ---------- */

// Common jobs with typical intervals, to save typing. The manual decides.
const IDEAS = [
  ['Oil and filter', 100, 12],
  ['Fuel filter', 200, 12],
  ['Impeller', 200, 12],
  ['Gearbox oil', 200, 24],
  ['Drive belt', 400, 24],
  ['Anodes', null, 12],
];

let serviceEdit = null; // { engine, service, initial }

function openServiceEditor(engine, service = null) {
  const label = labelOf(engine);
  const initial = {
    name: service ? service.name : '',
    hours: service?.everyHours ?? '',
    months: service?.everyMonths ?? '',
    'done-hours': editableHours(service ? service.doneRunTime : engine.runTime),
    'done-date': service ? service.doneOn : today,
  };
  serviceEdit = { engine, service, initial };
  $('service-editor-title').textContent = service
    ? `Edit ${service.name}`
    : `Service reminder for ${label}`;
  Object.entries(initial).forEach(([field, value]) => {
    $(`service-${field}`).value = value;
    $(`service-${field}`).setAttribute('aria-invalid', 'false');
  });
  $('service-done-date').max = today;
  $('service-editor-ideas').hidden = !!service;
  $('service-editor-remove').hidden = !service;
  $('service-editor-error').textContent = '';
  setPending('service-editor', false);
  $('service-editor').showModal();
}

IDEAS.forEach(([name, hours, months]) => {
  const idea = document.createElement('button');
  idea.type = 'button';
  idea.className = 'button';
  idea.textContent = name;
  idea.addEventListener('click', () => {
    $('service-name').value = name;
    $('service-hours').value = hours ?? '';
    $('service-months').value = months ?? '';
    $('service-name').setAttribute('aria-invalid', 'false');
    $('service-editor-error').textContent = '';
  });
  $('service-editor-ideas').append(idea);
});

$('service-editor-cancel').addEventListener('click', () =>
  $('service-editor').close(),
);
$('service-editor').addEventListener('close', () => {
  if (!$('service-editor').open) serviceEdit = null;
});

// Returns what the form describes, or the problem and where it is.
function readServiceForm() {
  const value = (field) => $(`service-${field}`).value;
  const name = value('name').trim();
  if (!name) return { field: 'name', problem: 'Type what needs doing.' };
  const everyHours = parseInterval(value('hours'));
  if (Number.isNaN(everyHours) || everyHours > 100000) {
    return { field: 'hours', problem: 'Type hours as a number, like 100.' };
  }
  const everyMonths = parseInterval(value('months'));
  if (
    everyMonths !== null &&
    (!Number.isInteger(everyMonths) || everyMonths > 600)
  ) {
    return { field: 'months', problem: 'Type whole months, like 12.' };
  }
  if (everyHours === null && everyMonths === null) {
    return { field: 'hours', problem: 'Fill in hours, months or both.' };
  }
  const newHours = value('done-hours') !== serviceEdit.initial['done-hours'];
  if (newHours && parseDoneHours(value('done-hours')) === null) {
    return {
      field: 'done-hours',
      problem: 'Type hours, like 1250.5 or 1250:30.',
    };
  }
  // More than a rounding error above the total. Correcting the total later would
  // move the reminder too, so that comes first.
  const { engine } = cards.get(serviceEdit.engine.path) || serviceEdit;
  const total = engine.runTime;
  if (newHours && parseDoneHours(value('done-hours')) > total + 60) {
    return {
      field: 'done-hours',
      problem: `The engine has only run ${duration(total)}. If that’s wrong, correct its total with Edit engine first.`,
    };
  }
  if (!value('done-date')) {
    return { field: 'done-date', problem: 'Choose when it was last done.' };
  }
  if (value('done-date') !== serviceEdit.initial['done-date']) {
    if (value('done-date') < $('service-done-date').min) {
      return { field: 'done-date', problem: 'Check the year.' };
    }
    if (value('done-date') > today) {
      return { field: 'done-date', problem: 'Choose today or an earlier day.' };
    }
  }
  return { service: { name, everyHours, everyMonths } };
}

// When it was last done, or undefined if that wasn't changed. Untouched hours
// keep their exact value: the stored one, or the engine's total for a new job.
function readServiceDone() {
  const { service, initial } = serviceEdit;
  const value = (field) => $(`service-${field}`).value;
  const newHours = value('done-hours') !== initial['done-hours'];
  const newDate = value('done-date') !== initial['done-date'];
  if (service && !newHours && !newDate) return undefined;
  const done = {};
  if (newHours) done.runTime = parseDoneHours(value('done-hours'));
  else if (service) done.runTime = service.doneRunTime;
  // The day that is shown, even if it has passed while the dialog was open.
  done.date = value('done-date');
  return done;
}

$('service-editor').addEventListener('submit', async (event) => {
  event.preventDefault();
  const session = serviceEdit;
  const { engine, service } = session;
  const form = readServiceForm();
  ['name', 'hours', 'months', 'done-hours', 'done-date'].forEach((field) =>
    $(`service-${field}`).setAttribute(
      'aria-invalid',
      String(form.field === field),
    ),
  );
  $('service-editor-error').textContent = form.problem || '';
  if (form.problem) {
    $(`service-${form.field}`).focus();
    return;
  }
  const body = { ...form.service, done: readServiceDone() };
  // Somebody may have marked the job done meanwhile.
  if (service && body.done) body.doneId = service.doneId;
  await submitDialog({
    name: 'service-editor',
    isOpen: () => serviceEdit === session,
    send: () =>
      service
        ? updateService(engine, service.id, body)
        : addService(engine, body),
    done: `${form.service.name} saved`,
    failed: 'Not saved',
  });
});

$('service-editor-remove').addEventListener('click', async () => {
  const session = serviceEdit;
  const { engine, service } = session;
  await submitDialog({
    name: 'service-editor',
    isOpen: () => serviceEdit === session,
    send: () => removeService(engine, service.id),
    done: ({ engine: latest, removalId }) =>
      showToast(`${service.name} reminder removed`, () =>
        runUndo(unremoveKey(engine.path), () =>
          putBack(latest, service, removalId),
        ),
      ),
    failed: 'Not removed',
  });
});

/* ---------- Start ---------- */

document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(refreshTimer);
  else {
    // Someone may have signed in or out in another tab.
    accessIsStale = true;
    refresh();
  }
});

setUpDisplay();
setLink('wait', 'Connecting');
refresh();
