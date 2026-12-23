import {
  getAccess,
  getEngines,
  removeEngine,
  resetTripHours,
  undoTripReset,
  updateEngine,
} from './api.js';
import {
  ago,
  byPosition,
  duration,
  editableHours,
  engineName,
  meterDigits,
  parseHours,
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
const busy = new Set(); // paths of engines whose trip is being reset or restored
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
        'edit',
      ].map((name) => [name, part(name)]),
    ),
  };
  card.parts.reset.addEventListener('click', () => resetTrip(card.engine));
  card.parts.undo.addEventListener('click', () => {
    const { lastTrip } = card.engine;
    runUndo(path, () => undoReset(path, lastTrip.id));
  });
  card.parts.edit.addEventListener('click', () => openEditor(card.engine));
  cards.set(path, card);
  return card;
}

function updateTripButtons({ engine, parts }) {
  parts.reset.disabled = engine.runTimeTrip === 0 || busy.has(engine.path);
  parts.undo.disabled = busy.has(engine.path);
}

// A second tap while the server works on the first must not count.
function setBusy(path, value) {
  if (value) busy.add(path);
  else busy.delete(path);
  const card = cards.get(path);
  if (card) updateTripButtons(card);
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

  const { lastTrip } = engine;
  parts.undo.hidden = !access.trip || !lastTrip;
  if (lastTrip) {
    setText(parts.undo, `Undo reset of ${duration(lastTrip.runTime)}`);
  }
  parts.reset.hidden = !access.trip;
  updateTripButtons(card);
  parts.reset.setAttribute('aria-label', `Reset trip hours for ${label}`);
  parts.edit.hidden = !access.admin;
  parts.edit.setAttribute('aria-label', `Edit ${label}`);
  return card.root;
}

function render(engines) {
  const sorted = [...engines].sort(byPosition);
  const names = sorted.map(engineName);
  const container = $('engines');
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

async function runUndo(path, undo) {
  if (busy.has(path)) return;
  setBusy(path, true);
  try {
    showToast(await undo());
  } catch (error) {
    showToast(`Couldn’t undo. ${error.message}.`);
  }
  setBusy(path, false);
  refresh();
}

$('toast-undo').addEventListener('click', () => {
  const undo = undoAction;
  hideToast();
  if (undo) undo();
});

async function resetTrip({ path, tripId }) {
  if (busy.has(path)) return;
  const label = labelOf({ path });
  setBusy(path, true);
  try {
    await resetTripHours(path, tripId);
    showToast(`${label} trip reset`, () =>
      runUndo(path, () => undoReset(path, tripId)),
    );
  } catch (error) {
    showToast(
      error.kind === 'offline'
        ? // It may have worked. If so, the card shows that and offers to undo it.
          `No answer from the server. Check the ${label} trip once it’s back.`
        : `Trip not reset. ${error.message}.`,
    );
  }
  setBusy(path, false);
  refresh();
}

/* ---------- Edit dialog ---------- */

// What each dialog is open for. An answer that arrives after its dialog was
// closed or reopened finds a different object here and leaves the dialog alone.
let editing = null; // { engine, label, initial }
let removing = null; // { engine, label }

// Runs a dialog's request and shows how it went.
async function submitDialog({ name, isOpen, send, done, failed }) {
  const button = $(name === 'editor' ? 'editor-save' : 'remover-confirm');
  button.disabled = true;
  try {
    await send();
    if (isOpen()) $(name).close();
    showToast(done);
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
    if (isOpen()) button.disabled = false;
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
  $('editor-save').disabled = false;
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
    `This erases its ${duration(engine.runTime)} for good. If the engine reports again, it comes back starting from zero.`;
  // The other entry takes over when the way engines are detected is switched.
  if ([...cards.values()].some(isTwinOf(engine))) {
    $('remover-text').textContent +=
      ' Its other entry stays, and its hours are used if you change how the plugin detects engines.';
  }
  $('remover-error').textContent = '';
  $('remover-confirm').disabled = false;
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
