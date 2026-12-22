import {
  addToTrip,
  getAccess,
  getEngines,
  removeEngine,
  setTrip,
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
const LOST_MS = 60000; // time to reconnect and undo
const PLUGIN_SETTINGS =
  '/admin/#/serverConfiguration/plugins/signalk-engine-hours';

const $ = (id) => document.getElementById(id);
const cards = new Map(); // engine path -> { root, parts, engine }
let access = { signedIn: true, trip: true, admin: true };
let accessIsStale = true; // look it up again on the next successful load
let boatMode = null;
const resetting = new Set(); // paths of engines whose trip is being reset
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

function showToast(text, undo = null, time = undo ? UNDO_MS : MESSAGE_MS) {
  clearTimeout(toastTimer);
  undoAction = undo;
  $('toast-text').textContent = text;
  $('toast-undo').hidden = !undo;
  $('toast').hidden = false;
  toastTimer = setTimeout(hideToast, time);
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
        'reset',
        'last',
        'edit',
      ].map((name) => [name, part(name)]),
    ),
  };
  card.parts.reset.addEventListener('click', () => resetTrip(card.engine));
  card.parts.edit.addEventListener('click', () => openEditor(card.engine));
  cards.set(path, card);
  return card;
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

  parts.reset.hidden = !access.trip;
  parts.reset.disabled = engine.runTimeTrip === 0 || resetting.has(engine.path);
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

const labelOf = (engine) => cards.get(engine.path)?.parts.name.textContent;

// Undoes a reset that may or may not have happened. `engine` is as it was before.
async function restoreTrip(engine) {
  const { engines } = await getEngines();
  const now = engines.find((item) => item.path === engine.path);
  // A trip only gets shorter by a reset. Adding keeps the time counted since.
  if (!now || now.runTimeTrip < engine.runTimeTrip) {
    await addToTrip(engine.path, engine.runTimeTrip);
  }
}

async function resetTrip(engine) {
  if (resetting.has(engine.path)) return;
  const label = labelOf(engine);
  const button = cards.get(engine.path).parts.reset;
  // A second tap would find an empty trip and spoil the undo.
  resetting.add(engine.path);
  button.disabled = true;
  try {
    const { previous } = await setTrip(engine.path, 0);
    // Added on top of anything counted since the reset.
    showToast(`${label} trip reset`, () => addToTrip(engine.path, previous));
  } catch (error) {
    if (error.kind === 'offline') {
      // It may have been reset all the same. Offer to put the trip back.
      showToast(
        `No answer from the server. ${label} trip was ${editableHours(engine.runTimeTrip)} h.`,
        () => restoreTrip(engine),
        LOST_MS,
      );
    } else {
      showToast(`Trip not reset. ${error.message}.`);
    }
    button.disabled = false;
  }
  resetting.delete(engine.path);
  refresh();
}

$('toast-undo').addEventListener('click', async () => {
  const undo = undoAction;
  hideToast();
  if (!undo) return;
  try {
    await undo();
    showToast('Trip hours restored');
  } catch (error) {
    showToast(`Couldn’t undo. ${error.message}.`);
  }
  refresh();
});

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
    const problem = `${failed}. ${error.message}.`;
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
  if (!Object.keys(changes).length) {
    $('editor').close();
    return;
  }

  await submitDialog({
    name: 'editor',
    isOpen: () => editing === session,
    send: () => updateEngine(engine.path, changes),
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
    send: () => removeEngine(session.engine.path),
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
