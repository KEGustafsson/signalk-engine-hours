const {
  copyFile,
  readdir,
  readFile,
  rename,
  writeFile,
} = require('fs/promises');
const { dirname, join } = require('path');
const { version } = require('./package.json');
const { dayOf } = require('./lib/dates');
const {
  MAX_SERVICES,
  cleanName,
  createId,
  describeService,
  loadServices,
  UNDO_MS,
  newId,
  newInterval,
  parseDefinition,
  parseDone,
  shiftServices,
} = require('./lib/service');

module.exports = function createPlugin(app) {
  const plugin = {};
  plugin.id = 'signalk-engine-hours';
  plugin.name = 'SignalK Engine Hours Logger';
  plugin.description =
    'Persistent engine hour logger. Log all engines, which report revolutions to SignalK';

  // Validates a SignalK propulsion path. Shared by the file loader and the
  // PUT endpoint so untrusted data cannot reach the persisted store / web UI.
  const VALID_PATH = /^propulsion\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_.]+$/;
  // Upper bound on engines accepted in a single PUT — guards against unbounded
  // payloads exhausting memory / disk.
  const MAX_ENGINES = 64;
  // The two leaf paths the plugin can monitor. An engine keeps its hours when the
  // user switches between them (see parseStored).
  const MONITORED_PATH = /^propulsion\.([^.]+)\.(?:revolutions|state)$/;
  // Reminders can also fall due by date, so look again while nothing runs.
  const SERVICE_CHECK_MS = 3600 * 1000;
  // Accrual is capped at this many sampling periods to absorb a couple of
  // missed updates without counting a long data gap / forward clock jump as
  // continuous runtime.
  const MAX_STEP_PERIODS = 3;
  // Marks the copy of a file whose hours couldn't all be read.
  const DAMAGED = 'corrupt';
  // If the server doesn't take a report, try again after this long.
  const RETRY_MS = 60 * 1000;
  // Default minimum report interval (hours). Values are otherwise only
  // published on change, so a stopped engine would go silent indefinitely.
  const DEFAULT_MIN_REPORT_HOURS = 12;
  // setTimeout overflows (fires immediately) above 2^31-1 ms (~24.8 days);
  // cap the interval well below that.
  const MAX_MIN_REPORT_HOURS = 24 * 7;

  let engines = { paths: [] };
  let unsubscribes = [];
  let enginesFile;
  let writePromise = Promise.resolve();
  let lastChange = Promise.resolve(); // settles when the latest change is saved
  let writeDirty = false;
  // How to keep engines.json as it is before the first save replaces it:
  // { suffix, copy }, or null if this version wrote it.
  let original = null;
  let saveFailed = false; // the last one, so the page can tell
  // Name of a kept file whose hours couldn't all be read, for the page to tell.
  // Undefined if it isn't known whether there is one.
  let damagedFile = null;
  let started = false;
  let stopped = Promise.resolve(); // the previous run's last save
  let loaded = Promise.resolve(); // settles when the stored engines are in
  let ready = false; // they are in, so totals are complete
  let writeTimer = null;
  const metaPublished = new Set();
  // engine -> number of reports it has sent, to tell if any came in meanwhile.
  const reports = new WeakMap();
  // Lists that changed after they were stopped, or whose save failed then.
  const unsaved = new WeakSet();
  // path -> arrival time (ms) of its latest delta in this session.
  const lastSeen = new Map();
  // notification path -> message shown there now, so only changes are sent. Kept
  // while the plugin is stopped, because the server keeps showing them.
  const notified = new Map();
  // Lists with a change that is being saved, and applied after that.
  const changing = new WeakSet();
  let serviceTimer = null;
  let staleAfterMs = 0;
  let monitorPath = '';
  // path -> timer re-publishing that engine's values if nothing else has
  // within the minimum report interval.
  const reportTimers = new Map();
  let minReportIntervalMs = 0;

  function clearReportTimer(path) {
    const timer = reportTimers.get(path);
    if (timer) {
      clearTimeout(timer);
      reportTimers.delete(path);
    }
  }

  function clearAllReportTimers() {
    reportTimers.forEach((timer) => clearTimeout(timer));
    reportTimers.clear();
  }

  // Stored hours are never replaced without keeping them: a file from another
  // version, or one whose hours couldn't all be read, stays under another name.
  // If that fails the save after it fails too, and the file stays as it is.
  async function keepOriginal() {
    if (!original) return;
    const { suffix, copy } = original;
    const name = `engines.json.${suffix}-${Date.now()}`;
    let source = enginesFile;
    try {
      if (copy) {
        // It gets its name when it is complete.
        source = `${enginesFile}.tmp`;
        await copyFile(enginesFile, source);
      }
      await rename(source, join(dirname(enginesFile), name));
      if (suffix === DAMAGED) damagedFile = name;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    original = null;
  }

  // Looks for the latest such file. It counts until somebody moves it away.
  async function findDamaged() {
    const known = damagedFile;
    let found = known || undefined;
    try {
      const names = await readdir(dirname(enginesFile));
      const damaged = names.filter((name) =>
        name.startsWith(`engines.json.${DAMAGED}-`),
      );
      found = damaged.sort().pop() || null;
    } catch (err) {
      app.debug(`Error reading the data folder: ${err.message}`);
    }
    if (damagedFile === known) damagedFile = found; // else one was just kept
  }

  async function save(data) {
    try {
      await keepOriginal();
      const tmpFile = `${enginesFile}.tmp`;
      // The engines come last: a file that is cut off still says what was
      // monitored.
      const { paths, ...about } = data;
      const content = JSON.stringify({ engines: { ...about, paths } });
      await writeFile(tmpFile, content, 'utf-8');
      await rename(tmpFile, enginesFile);
      saveFailed = false;
    } catch (err) {
      saveFailed = true;
      throw err;
    }
  }

  // Saves run one at a time, in order. Each stores the hours as they are when it
  // runs.
  function queueSave(job) {
    // This save covers any pending debounced one.
    if (writeTimer) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    writeDirty = false;
    writePromise = writePromise
      // Keep the chain alive after a failed write, but don't swallow silently —
      // the failing caller logs its own error; this surfaces stale ones too.
      .catch((err) => app.debug(`Previous write failed: ${err.message}`))
      .then(job);
    return writePromise;
  }

  function writeToPersistentStore(data) {
    return queueSave(() => save(data));
  }

  function scheduleDebouncedWrite() {
    if (!started) return; // stopped: `engines` is empty now
    writeDirty = true;
    if (!writeTimer) {
      writeTimer = setTimeout(() => {
        writeTimer = null;
        if (writeDirty) {
          writeDirty = false;
          writeToPersistentStore(engines).catch((err) => {
            app.debug(`Write error: ${err.message}`);
            // The engine may be off by now, and the power may go next.
            scheduleDebouncedWrite();
          });
        }
      }, 5000);
    }
  }

  function flushWrite() {
    if (writeTimer) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    if (writeDirty) {
      writeDirty = false;
      return writeToPersistentStore(engines);
    }
    return writePromise;
  }

  const isDuration = (val) => Number.isFinite(val) && val >= 0;

  function sanitizeNumber(val, fallback) {
    return isDuration(val) ? val : fallback;
  }

  // Also reads a number that was stored as text.
  const toNumber = (val) =>
    typeof val === 'string' && val.trim() ? Number(val) : val;

  // Every trip has an id. A reset names the trip it ends, so a late or repeated
  // request can't end a newer one. Anything else that sets the trip counter
  // starts a new trip too.
  const newTrip = (runTimeTrip, lastTrip = null) => ({
    runTimeTrip,
    tripId: newId(),
    lastTrip, // { id, runTime, endedAt } of the trip a reset ended, for undo
  });

  function loadTrip(p) {
    const trip = newTrip(sanitizeNumber(toNumber(p.runTimeTrip), 0));
    if (typeof p.tripId === 'string' && p.tripId) trip.tripId = p.tripId;
    const last = p.lastTrip;
    if (
      last &&
      typeof last.id === 'string' &&
      isDuration(last.runTime) &&
      Number.isFinite(Date.parse(last.endedAt))
    ) {
      const { id, runTime, endedAt } = last;
      trip.lastTrip = { id, runTime, endedAt };
    }
    return trip;
  }

  function loadRemoved(item) {
    if (!item) return null;
    const { removalId, revision, removedAt } = item;
    const [service] = loadServices([item.service]);
    return service ? { removalId, service, revision, removedAt } : null;
  }

  function parseJson(text) {
    try {
      return JSON.parse(text);
    } catch (err) {
      return null;
    }
  }

  // Reads the object that starts at `start`, up to the first damage. What comes
  // after that isn't used, because it may belong to the next engine already.
  // `whole` tells whether nothing is damaged.
  function readObject(content, start) {
    const open = []; // what would close the brackets that are open, innermost first
    const parts = []; // every place where a value ends
    let inText = false;
    let i = start;
    for (; i < content.length && (i === start || open.length); i += 1) {
      const char = content[i];
      if (char === '\\') i += 1;
      else if (char === '"') inText = !inText;
      else if (!inText && char === '{') open.unshift('}');
      else if (!inText && char === '[') open.unshift(']');
      else if (!inText && '}]'.includes(char)) open.shift();
      else if (
        !inText &&
        char === ',' &&
        // No version writes a comma in front of a digit: that is in a number.
        !/^\s*[\d.,]/.test(content.slice(i + 1))
      ) {
        parts.push({ end: i, closing: open.join('') });
      }
    }
    // A number at the very end of the file may be cut off.
    const all = content.slice(start, i);
    const value = !/[\d.eE+-]\s*$/.test(all) && parseJson(all + open.join(''));
    if (value) return { value, whole: !open.length };
    // If it can be read up to one place, it can be read up to all those before.
    const upTo = ({ end, closing }) =>
      parseJson(content.slice(start, end) + closing);
    let readable = 0;
    let unreadable = parts.length + 1;
    while (unreadable - readable > 1) {
      const middle = Math.floor((readable + unreadable) / 2);
      if (upTo(parts[middle - 1])) readable = middle;
      else unreadable = middle;
    }
    return { value: readable ? upTo(parts[readable - 1]) : null, whole: false };
  }

  // Reads what is left in a file that isn't valid JSON any more, for example cut
  // off by a power failure, or edited by hand and left with a comma too many.
  function salvage(content) {
    const text = content.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (part) =>
      part === ',' ? '' : part,
    );
    // Only where a key follows: a brace in a name isn't the start of an object.
    const objects = Array.from(
      text.matchAll(/{(?=\s*"(?:[^"\\]|\\.)*"\s*:)/g),
      ({ index }) => readObject(text, index),
    );
    // Everything is there, and remains of an older file follow. Those could bring
    // back an engine that was removed.
    const [file] = objects;
    const list = (file && file.value && file.value.engines) || {};
    if (Array.isArray(list.paths) && file.whole) return list;
    // Otherwise each engine on its own.
    return {
      ...list,
      paths: objects
        .map(({ value }) => value)
        .filter((item) => item && typeof item.path === 'string'),
    };
  }

  function parseFile(content) {
    try {
      const { engines: data } = JSON.parse(content) || {};
      if (data && Array.isArray(data.paths)) return data;
      app.debug('Invalid data structure in engines.json');
    } catch (parseError) {
      app.debug(`Error parsing engines.json: ${parseError.message}`);
    }
    return { ...salvage(content), damaged: true };
  }

  // Reads the stored engines. Also returns whether the file is to be saved again
  // to name the path and version, and under which name to keep it before that.
  // `monitored` is the path of the run that loads them: by now, another run with
  // other settings may have started.
  function parseStored(content, monitored) {
    const data = parseFile(content);
    let { damaged = false } = data;
    const stored = data.paths
      // Drop entries whose path doesn't match the propulsion format — an
      // untrusted/corrupt path must not reach GET /hours or the UI.
      .filter((p) => {
        const ok = p && typeof p.path === 'string' && VALID_PATH.test(p.path);
        if (!ok) {
          damaged = true;
          app.debug(
            `Skipping engine with invalid path: ${JSON.stringify(p && p.path)}`,
          );
        }
        return ok;
      })
      .map((p) => {
        const runTime = toNumber(p.runTime);
        // The oldest versions had no trip.
        const trip = p.runTimeTrip === undefined ? 0 : toNumber(p.runTimeTrip);
        const services = loadServices(p.services);
        const lost =
          p.services &&
          !(Array.isArray(p.services) && p.services.length === services.length);
        if (lost || !isDuration(runTime) || !isDuration(trip)) damaged = true;
        return {
          path: p.path,
          name: cleanName(p.name),
          runTime: sanitizeNumber(runTime, 0),
          ...loadTrip(p),
          revision: typeof p.revision === 'string' ? p.revision : newId(),
          running: false, // intentionally non-durable: prevents phantom time accrual across restarts
          time: Number.isFinite(Date.parse(p.time))
            ? p.time
            : new Date().toISOString(),
          services,
          removed: loadRemoved(p.removed),
          // Below zero after a correction to less than what was counted.
          startTotal: Number.isFinite(p.startTotal) ? p.startTotal : undefined,
        };
      })
      // One entry per path: the one with the most hours, so none are lost.
      .filter((p, i, all) => {
        const twins = all.filter((q) => q.path === p.path);
        if (twins.length > 1) damaged = true;
        const most = Math.max(...twins.map((q) => q.runTime));
        return p === twins.find((q) => q.runTime === most);
      });
    let keepAs = null;
    if (damaged) keepAs = DAMAGED;
    else if (data.version !== version) keepAs = 'backup';
    // Only after switching: an engine that was removed must stay removed. Files
    // from before 1.8 don't say what was monitored, so nothing is known to have
    // changed. If it isn't known because the file is damaged, an engine too many
    // is better than hours that are left behind. The path is added to the file
    // right after loading.
    const { monitorPath: last = damaged ? null : monitored } = data;
    const outdated = data.monitorPath !== monitored || keepAs !== null;
    if (last === monitored) return { stored, outdated, keepAs };
    // The user has switched between revolutions and state. Carry the engine's
    // hours over instead of starting again from zero, unless it already has an
    // entry of its own under the path that is monitored now.
    stored.forEach((engine) => {
      const match = engine.path.match(MONITORED_PATH);
      const path = match && monitored.replace('*', match[1]);
      if (
        path &&
        MONITORED_PATH.test(path) &&
        !stored.some((item) => item.path === path)
      ) {
        app.debug(`${engine.path} is now monitored as ${path}`);
        Object.assign(engine, { path });
      }
    });
    return { stored, outdated, keepAs };
  }

  // Adds the time one entry counted to another entry for the same engine.
  function addCounted(engine, from, seconds, tripSeconds) {
    Object.assign(engine, {
      runTime: engine.runTime + seconds,
      runTimeTrip: engine.runTimeTrip + tripSeconds,
      running: from.running,
      // A stopped report says nothing about when the engine last ran.
      time: from.running || seconds > 0 ? from.time : engine.time,
    });
  }

  // Puts the stored engines in `list`, adding what was counted since the start.
  function mergeStored(list, stored) {
    const live = list.paths;
    stored.forEach((engine) => {
      const counted = live.find((item) => item.path === engine.path);
      if (counted) {
        const { startTotal = engine.runTime } = engine;
        Object.assign(engine, { startTotal });
        addCounted(engine, counted, counted.runTime, counted.runTimeTrip);
      }
    });
    Object.assign(list, {
      paths: [
        ...stored,
        ...live.filter((item) => !stored.some((e) => e.path === item.path)),
      ],
    });
  }

  // Shaped like a loaded engine.
  function newEngine(path) {
    return {
      path,
      runTime: 0,
      ...newTrip(0),
      revision: newId(),
      running: false,
      time: new Date().toISOString(),
      services: [],
    };
  }

  // Saves a change to the engines first and applies it once that worked, so a
  // change that can't be saved never shows anywhere. `edits` maps an engine to
  // its new values, `arrange` returns the new list. Time that engines count while
  // the save is pending is added to the values they get.
  function saveChange(edits, arrange = (paths) => paths) {
    const list = engines;
    const start = new Map(
      list.paths.map((engine) => [
        engine,
        { ...engine, reports: reports.get(engine) },
      ]),
    );
    const edited = (engine) => {
      const next = { ...engine, ...edits.get(engine) };
      ['runTime', 'runTimeTrip'].forEach((key) => {
        if (edits.has(engine) && key in edits.get(engine)) {
          next[key] += engine[key] - start.get(engine)[key];
        }
      });
      // A corrected total leaves what was counted since the start as it is.
      if (next.startTotal !== undefined) {
        next.startTotal += next.runTime - engine.runTime;
      }
      return next;
    };
    changing.add(list);
    return queueSave(async () => {
      await save({ ...list, paths: arrange(list.paths).map(edited) });
      edits.forEach((values, engine) => Object.assign(engine, edited(engine)));
      const before = list.paths;
      list.paths = arrange(before);
      // An engine that reported while it was being removed is back, from zero, as
      // it would be if it had reported a moment later.
      before.forEach((engine) => {
        if (list.paths.some((item) => item.path === engine.path)) return;
        const from = start.get(engine);
        if (!from || reports.get(engine) === from.reports) return;
        const seconds = engine.runTime - from.runTime;
        const back = newEngine(engine.path);
        addCounted(back, engine, seconds, seconds);
        list.paths.push(back);
        if (engines === list) scheduleDebouncedWrite();
        else unsaved.add(list);
      });
    }).finally(() => {
      changing.delete(list);
      // eslint-disable-next-line no-use-before-define -- they call each other
      if (engines === list) checkAllServices();
    });
  }

  // Two stored entries can share an engine id (one per monitored path, from
  // before switching carried hours over). Both map to the same Signal K paths,
  // so only the one being monitored may publish.
  function isPublisher(engine) {
    const id = engine.path.split('.')[1];
    const same = engines.paths.filter((item) => item.path.split('.')[1] === id);
    const monitored = same.find(
      (item) => item.path === monitorPath.replace('*', id),
    );
    return engine === (monitored || same[0]);
  }

  // `running` alone goes stale when the ignition also powers the sensor: the
  // data just stops. Treat a silent engine as stopped.
  function isRunning(engine) {
    return (
      !!engine.running &&
      lastSeen.has(engine.path) &&
      Date.now() - lastSeen.get(engine.path) <= staleAfterMs
    );
  }

  const isRecent = (iso) => Date.now() - Date.parse(iso) < UNDO_MS;

  // The reminder that can be put back: the last one removed, for a day, as long as
  // nobody has edited the engine since. A new total would have moved it.
  function restorable({ removed, revision }) {
    return removed &&
      removed.revision === revision &&
      isRecent(removed.removedAt)
      ? removed.service
      : null;
  }

  function describeEngine(engine) {
    const removed = restorable(engine);
    return {
      path: engine.path,
      id: engine.path.split('.')[1],
      name: engine.name || null,
      runTime: engine.runTime,
      runTimeTrip: engine.runTimeTrip,
      tripId: engine.tripId,
      // The trip that a recent reset ended, so anyone can still take it back.
      lastTrip:
        engine.lastTrip && isRecent(engine.lastTrip.endedAt)
          ? { id: engine.lastTrip.id, runTime: engine.lastTrip.runTime }
          : null,
      revision: engine.revision,
      // False for the second entry of an engine that is stored twice.
      publishes: isPublisher(engine),
      running: isRunning(engine),
      lastRun: engine.runTime > 0 ? engine.time : null,
      removedService: removed && {
        id: removed.id,
        name: removed.name,
        removalId: engine.removed.removalId,
      },
      services: engine.services.map((service) =>
        describeService(service, engine.runTime, Date.now()),
      ),
    };
  }

  // Publishes a reminder as a Signal K notification when it changes, so every app
  // and plugin on the boat can show it.
  function notify(path, state, message) {
    if (notified.get(path) === message) return;
    const levels = { ok: 'normal', soon: 'alert', due: 'warn' };
    app.handleMessage(plugin.id, {
      context: `vessels.${app.selfId}`,
      updates: [
        {
          source: { label: plugin.id },
          timestamp: new Date().toISOString(),
          values: [
            {
              path,
              value: {
                state: levels[state],
                method: state === 'ok' ? [] : ['visual'],
                message,
              },
            },
          ],
        },
      ],
    });
    notified.set(path, message);
  }

  const notificationPath = (engine, id) =>
    `notifications.propulsion.${engine.path.split('.')[1]}.service.${id}`;

  function checkServices(engine) {
    if (!ready || !isPublisher(engine)) return;
    const id = engine.path.split('.')[1];
    const engineName = engine.name || id[0].toUpperCase() + id.slice(1);
    const messages = {
      ok: 'is up to date',
      soon: 'is due soon',
      due: 'is due',
    };
    try {
      engine.services.forEach((service) => {
        const { state } = describeService(service, engine.runTime, Date.now());
        notify(
          notificationPath(engine, service.id),
          state,
          `${service.name} ${messages[state]} (${engineName})`,
        );
      });
    } catch (err) {
      app.debug(`Notifying failed: ${err.message}`);
      // eslint-disable-next-line no-use-before-define -- they call each other
      armReportTimer(engine.path, RETRY_MS);
    }
  }

  // An engine can be stored twice, by its revolutions and by its state. Its
  // reminders belong to the entry that is sent to Signal K. This moves them there
  // after another entry has taken over, and returns whether it moved any. They
  // are saved together with the hours, so they can't be half moved. Until
  // an entry has taken over, `startTotal` is its total before it counted anything.
  function settleReminders() {
    let moved = false;
    engines.paths.forEach((from) => {
      const removed = restorable(from);
      if (isPublisher(from) || !(from.services.length || removed)) return;
      const id = from.path.split('.')[1];
      const to = engines.paths.find(
        (item) => item.path.split('.')[1] === id && isPublisher(item),
      );
      if (to.services.length) return;
      // The hours left stay the same, less what it has run since it took over.
      const { startTotal = to.runTime } = to;
      const move = (services) =>
        shiftServices(services, from.runTime, startTotal);
      const revision = newId();
      Object.assign(to, {
        services: move(from.services),
        revision,
        removed: removed && {
          removalId: from.removed.removalId,
          service: move([removed])[0],
          revision,
          removedAt: from.removed.removedAt,
        },
      });
      Object.assign(from, { services: [], revision: newId(), removed: null });
      moved = true;
    });
    engines.paths
      .filter(isPublisher)
      .forEach((engine) => Object.assign(engine, { startTotal: undefined }));
    return moved;
  }

  // Updates every reminder's notification and clears those of removed ones.
  function checkAllServices() {
    if (!ready) return; // done at the end of loading
    // A change that is applied later may still give reminders to the old entry.
    // saveChange() comes back here.
    if (changing.has(engines)) return;
    if (settleReminders()) scheduleDebouncedWrite();
    engines.paths.forEach(checkServices);
    const current = new Set(
      engines.paths
        .filter(isPublisher)
        .flatMap((engine) =>
          engine.services.map((service) =>
            notificationPath(engine, service.id),
          ),
        ),
    );
    Array.from(notified.keys())
      .filter((path) => !current.has(path))
      .forEach((path) => {
        try {
          notify(path, 'ok', 'Service reminder removed');
          notified.delete(path);
        } catch (err) {
          app.debug(`Notifying failed: ${err.message}`); // tried again hourly
        }
      });
  }

  // Shown next to the plugin in the server's admin UI.
  function updateStatus() {
    if (!started || typeof app.setPluginStatus !== 'function') return;
    const names = engines.paths.map(
      (engine) => engine.name || engine.path.split('.')[1],
    );
    // Only for show, so a failure must not matter.
    try {
      app.setPluginStatus(
        names.length
          ? `Logging hours for ${names.join(', ')}`
          : `Waiting for engine data on ${monitorPath}`,
      );
    } catch (err) {
      app.debug(`Status not set: ${err.message}`);
    }
  }

  // Resolves the minimum report interval option (hours) to milliseconds.
  // 0 disables periodic reporting; invalid values fall back to the default.
  function resolveMinReportIntervalMs(value) {
    const hours =
      typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.min(value, MAX_MIN_REPORT_HOURS)
        : DEFAULT_MIN_REPORT_HOURS;
    return hours * 3600 * 1000;
  }

  // Set by start(); publishes an engine's values to SignalK.
  let reportData = () => {};

  // (Re)arms the periodic report for an engine. Every report resets the
  // timer, so values are re-sent only after a full quiet interval.
  function armReportTimer(path, delay = minReportIntervalMs) {
    clearReportTimer(path);
    if (!delay) return;
    const timer = setTimeout(() => {
      reportTimers.delete(path);
      const engine = engines.paths.find((item) => item.path === path);
      if (engine) {
        app.debug(`periodic report: ${path}`);
        reportData(engine, { stampNow: true });
        checkServices(engine);
      }
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    reportTimers.set(path, timer);
  }

  plugin.start = function start(options) {
    const updateRate = Math.max(1, options.updateRate || 60);
    minReportIntervalMs = resolveMinReportIntervalMs(options.minReportInterval);
    enginesFile = join(app.getDataDirPath(), 'engines.json');
    staleAfterMs = updateRate * MAX_STEP_PERIODS * 1000;
    monitorPath = options.monitorPath || 'propulsion.*.revolutions';

    // stampNow: publish with the current time instead of engine.time (the
    // last-running time), for re-sends and edits that are not new measurements.
    const publish = (engine, stampNow) => {
      const matches = engine.path.match(/^propulsion\.([^.]+)\./);
      if (!matches) {
        app.debug(`Cannot extract engine name from path: ${engine.path}`);
        return;
      }
      // Loading ends with a report of every engine.
      if (!ready || !isPublisher(engine)) return;
      const engineName = matches[1];
      app.handleMessage(plugin.id, {
        context: `vessels.${app.selfId}`,
        updates: [
          {
            source: { label: plugin.id },
            timestamp: (!stampNow && engine.time) || new Date().toISOString(),
            values: [
              {
                path: `propulsion.${engineName}.runTime`,
                value: engine.runTime || 0,
              },
              {
                path: `propulsion.${engineName}.runTimeTrip`,
                value: engine.runTimeTrip || 0,
              },
            ],
          },
        ],
      });
      if (!metaPublished.has(engineName)) {
        const runTimeMeta = app.getSelfPath(
          `propulsion.${engineName}.runTime.meta`,
        );
        const runTimeTripMeta = app.getSelfPath(
          `propulsion.${engineName}.runTimeTrip.meta`,
        );
        const metaUpdates = [];
        if (!runTimeMeta || !Object.keys(runTimeMeta).length) {
          metaUpdates.push({
            path: `propulsion.${engineName}.runTime`,
            value: { units: 's' },
          });
        }
        if (!runTimeTripMeta || !Object.keys(runTimeTripMeta).length) {
          metaUpdates.push({
            path: `propulsion.${engineName}.runTimeTrip`,
            value: { units: 's' },
          });
        }
        if (metaUpdates.length) {
          app.handleMessage(plugin.id, {
            context: `vessels.${app.selfId}`,
            updates: [{ meta: metaUpdates }],
          });
        }
        metaPublished.add(engineName);
      }
      setImmediate(() =>
        app.emit('connectionwrite', { providerId: plugin.id }),
      );
      armReportTimer(engine.path);
    };

    // The hours are counted and saved whether or not the server takes them.
    reportData = function report(engine, { stampNow = false } = {}) {
      try {
        publish(engine, stampNow);
      } catch (err) {
        app.debug(`Publishing failed: ${err.message}`);
        armReportTimer(engine.path, RETRY_MS);
      }
    };

    started = true;
    ready = false;
    // This run's engines. After a stop, `engines` is a different object.
    const list = engines;
    Object.assign(list, { monitorPath, version });
    let outdated = false; // the file doesn't name this path yet
    // A restart must not read the file before the previous run has saved it.
    loaded = stopped
      .catch(() => {})
      .then(() => {
        original = null;
        saveFailed = false; // what couldn't be saved is gone
        return readFile(enginesFile, 'utf-8');
      })
      .then((content) => {
        const file = parseStored(content, list.monitorPath);
        if (file.keepAs) original = { suffix: file.keepAs, copy: true };
        mergeStored(list, file.stored);
        outdated = file.outdated;
      })
      .catch((error) => {
        if (error.code === 'ENOENT') {
          app.debug('No engines file found, starting fresh');
        } else {
          app.debug(`Error reading engines file: ${error.message}`);
          original = { suffix: DAMAGED, copy: false };
        }
      })
      .then(() => {
        if (engines !== list) return; // stopped meanwhile
        ready = true;
        app.debug(`Number of engines: ${list.paths.length}`);
        app.debug(JSON.stringify(list.paths));
        // Stamped with now, like every re-send. The hours may have been edited
        // while the plugin was restarting.
        list.paths.forEach((engine) => reportData(engine, { stampNow: true }));
        outdated = settleReminders() || outdated;
        // In case the server still shows a reminder that was just removed.
        list.paths
          .filter((engine) => engine.removed)
          .map((engine) => notificationPath(engine, engine.removed.service.id))
          .filter((path) => !notified.has(path))
          .forEach((path) => notified.set(path, ''));
        checkAllServices();
        updateStatus();
      })
      // Also if stopped meanwhile: the next run may monitor the other path.
      .then(() => (outdated ? save(list) : undefined))
      .catch((err) => {
        app.debug(`Write error: ${err.message}`);
        if (engines === list) scheduleDebouncedWrite();
        else unsaved.add(list); // stop() tries again
      })
      .then(findDamaged);
    // Nothing is saved or changed until the stored hours are in.
    writePromise = loaded;
    lastChange = loaded;

    const subscription = {
      context: 'vessels.self',
      subscribe: [
        {
          path: monitorPath,
          period: updateRate * 1000,
        },
      ],
    };

    updateStatus();
    serviceTimer = setInterval(checkAllServices, SERVICE_CHECK_MS);
    if (typeof serviceTimer.unref === 'function') serviceTimer.unref();

    app.subscriptionmanager.subscribe(
      subscription,
      unsubscribes,
      (subscriptionError) => {
        app.debug(`Error: ${subscriptionError}`);
      },
      (delta) => {
        if (!delta.updates) return;
        delta.updates.forEach((u) => {
          if (!u.values) return;
          u.values.forEach((v) => {
            // Apply the same path contract used on load and in PUT, so an
            // unexpected delta path can't be persisted or served by GET /hours.
            if (typeof v.path !== 'string' || !VALID_PATH.test(v.path)) {
              app.debug(
                `Skipping delta with invalid path: ${JSON.stringify(v.path)}`,
              );
              return;
            }
            let engine = engines.paths.find((item) => item.path === v.path);
            let isNew = false;
            lastSeen.set(v.path, Date.now());

            if (!engine) {
              app.debug('new engine');
              isNew = true;
              engine = newEngine(v.path);
              engine.startTotal = 0;
              engines.paths.push(engine);
            }

            reports.set(engine, (reports.get(engine) || 0) + 1);
            const previousEngine = { ...engine };

            const tsMs = u.timestamp ? Date.parse(u.timestamp) : NaN;
            const deltaTime = Number.isFinite(tsMs)
              ? new Date(tsMs).toISOString()
              : new Date().toISOString();
            engine.running = v.value > 0 || v.value === 'started';

            if (previousEngine.running && previousEngine.time) {
              const prevMs = Date.parse(previousEngine.time);
              const currMs = Date.parse(deltaTime);
              let elapsedSeconds = 0;
              if (Number.isFinite(prevMs) && Number.isFinite(currMs)) {
                // Clamp the step: drop negative spans (clock skew / out-of-order
                // deltas) and cap forward jumps so a dropped data source or
                // clock step isn't counted as continuous runtime.
                const span = (currMs - prevMs) / 1000;
                elapsedSeconds = Math.min(
                  Math.max(0, span),
                  updateRate * MAX_STEP_PERIODS,
                );
              }
              engine.runTime += elapsedSeconds;
              engine.runTimeTrip += elapsedSeconds;
              app.debug('increment engine hours', {
                elapsedSeconds,
              });
            }

            if (engine.running) {
              engine.time = deltaTime;
            }

            if (
              isNew ||
              previousEngine.running !== engine.running ||
              previousEngine.runTime !== engine.runTime
            ) {
              app.debug('saving');
              scheduleDebouncedWrite();
              reportData(engine);
              checkServices(engine);
            }
            if (isNew) {
              updateStatus();
              checkAllServices();
            }
          });
        });
      },
    );
  };

  plugin.registerWithRouter = (router) => {
    // Servers with per-route access levels let crew accounts view the hours and
    // reset the trip counter. Older servers keep every plugin route admin-only.
    const access = (level) =>
      typeof router.access === 'function' ? router.access(level) : router;

    function withEngine(handler) {
      return (req, res) => {
        const engine = engines.paths.find(
          (item) => item.path === req.params.path,
        );
        if (!engine) {
          res.status(404).json({ message: 'Engine not found' });
          return undefined;
        }
        return handler(engine, req, res);
      };
    }

    // The server restricts these routes itself. This also applies the owner's
    // access rules for the propulsion path, where the server offers the check.
    function mayWrite(req) {
      return (
        !app.securityStrategy ||
        typeof app.securityStrategy.shouldAllowPut !== 'function' ||
        app.securityStrategy.shouldAllowPut(
          req,
          'vessels.self',
          { type: 'plugin', id: plugin.id },
          'propulsion',
        )
      );
    }

    // Publishes the engines and stops the timers of those that are gone.
    // Not if the plugin was restarted meanwhile: `run` holds the engines of the run
    // that made the change, and the next one publishes its own.
    function publishEngines(run) {
      if (engines !== run) return;
      const keep = new Set(engines.paths.map((engine) => engine.path));
      Array.from(reportTimers.keys())
        .filter((path) => !keep.has(path))
        .forEach(clearReportTimer);
      // Stamped with now: the values are current, while engine.time is when the
      // engine last ran.
      engines.paths.forEach((engine) => reportData(engine, { stampNow: true }));
      checkAllServices();
    }

    // Changes run one at a time: each starts from what the one before left.
    // `run` returns a promise that settles when its change is saved.
    function inTurn(res, run) {
      const list = engines;
      lastChange = lastChange
        .then(() => {
          // The plugin stopped, or stopped and started again, while waiting.
          if (!started || engines !== list) {
            res.status(503).json({ message: 'Plugin is stopped' });
            return undefined;
          }
          return run();
        })
        .catch((err) => {
          app.debug(`Change failed: ${err.message}`);
          if (!res.headersSent) {
            res.status(500).json({ message: 'Something went wrong' });
          }
        });
    }

    // For routes that change an engine. `handler` returns a promise that settles
    // when the change is saved, or nothing if it changed nothing.
    function changeEngine(handler) {
      const handle = withEngine(handler);
      return (req, res) => {
        if (!mayWrite(req)) {
          res.status(403).json({ message: 'Permission denied' });
          return;
        }
        inTurn(res, () => handle(req, res));
      };
    }

    // Saves a change and answers: `done` applies the consequences and returns the
    // reply, `failed` answers when saving didn't work.
    function answerWhenSaved(saving, done, failed) {
      return saving.then(
        () => {
          updateStatus();
          done();
        },
        (err) => {
          app.debug(`Write error: ${err.message}`);
          scheduleDebouncedWrite(); // the hours themselves still need saving
          failed();
        },
      );
    }

    // Saves new values for one engine, publishes them and answers with `reply`.
    function saveEngine(res, engine, values, reply = {}) {
      return answerWhenSaved(
        saveChange(new Map([[engine, values]])),
        () => {
          reportData(engine, { stampNow: true });
          checkAllServices();
          res.json({ ...reply, engine: describeEngine(engine) });
        },
        () => res.status(500).json({ message: 'Failed to save data' }),
      );
    }

    // For routes that list engines. A partial list must not get out: sent back
    // with PUT /hours it would remove the engines that were missing.
    const whenLoaded = (handler) => async (req, res) => {
      let current;
      do {
        current = loaded;
        // eslint-disable-next-line no-await-in-loop -- restarted meanwhile
        await current;
      } while (current !== loaded);
      if (started) handler(req, res);
      else res.status(503).json({ message: 'Plugin is stopped' });
    };

    const listEngines = (req, res) => {
      const mode =
        typeof app.getSelfPath === 'function'
          ? app.getSelfPath('environment.mode.value')
          : null;
      res.json({
        version,
        monitorPath,
        updateRate: staleAfterMs / MAX_STEP_PERIODS / 1000,
        mode: mode === 'day' || mode === 'night' ? mode : null,
        today: dayOf(new Date()),
        damagedFile: damagedFile || null,
        // Also while the old file couldn't be kept: nothing is saved over it.
        savingBlocked: saveFailed || original !== null,
        engines: engines.paths.map(describeEngine),
      });
      // For the next time: is it still there?
      if (damagedFile !== null) findDamaged();
    };
    access('readonly').get('/engines', whenLoaded(listEngines));

    // The everyday actions, which only need write access: end a trip or a service
    // interval, or take that back. Requests name what they end by its id, so one
    // that is late or repeated never touches what came after. `find` returns
    //   current   id of the running trip or interval
    //   last      the one that ended before it, if that can be taken back
    //   end       returns the engine's values once the current one has ended
    //   takeBack  returns its values with the last one back, or null if too late
    function addEndRoutes(route, action, idName, find) {
      const handle = (handler) =>
        changeEngine((engine, req, res) => {
          const id = req.body && req.body[idName];
          if (typeof id !== 'string' || !id) {
            res.status(400).json({ message: `Send the ${idName}` });
            return undefined;
          }
          const period = find(engine, req);
          if (!period) {
            res.status(404).json({ message: 'Reminder not found' });
            return undefined;
          }
          const ended = !!period.last && period.last.id === id;
          return handler({ engine, period, ended, id, res });
        });

      access('readwrite').post(
        `${route}/${action}`,
        handle(({ engine, period, ended, id, res }) => {
          if (ended) {
            // The same request again, repeated by a person, browser or proxy.
            reportData(engine, { stampNow: true });
            checkServices(engine);
            res.json({ engine: describeEngine(engine) });
            return undefined;
          }
          if (period.current !== id) {
            res.status(409).json({ message: 'It has changed meanwhile' });
            return undefined;
          }
          return saveEngine(res, engine, period.end());
        }),
      );

      // Answers `undone: false` if there is nothing to take back.
      access('readwrite').post(
        `${route}/undo`,
        handle(({ engine, period, ended, res }) => {
          const values = ended ? period.takeBack() : null;
          if (values) return saveEngine(res, engine, values, { undone: true });
          res.json({ undone: false, engine: describeEngine(engine) });
          return undefined;
        }),
      );
    }

    addEndRoutes('/engines/:path/trip', 'reset', 'tripId', (engine) => ({
      current: engine.tripId,
      last: engine.lastTrip,
      end: () =>
        newTrip(0, {
          id: engine.tripId,
          runTime: engine.runTimeTrip,
          endedAt: new Date().toISOString(),
        }),
      // Time counted since the reset stays.
      takeBack: () => {
        const { runTime, endedAt } = engine.lastTrip;
        const runTimeTrip = engine.runTimeTrip + runTime;
        return isRecent(endedAt) && isDuration(runTimeTrip)
          ? newTrip(runTimeTrip)
          : null;
      },
    }));

    // For edits by administrators. Each one names the revision of the engine that
    // the person was looking at. It is refused if somebody has edited the engine
    // since, or removed it and it reported again.
    function changeRevision(handler) {
      return changeEngine((engine, req, res) => {
        const revision = req.query && req.query.revision;
        if (typeof revision !== 'string' || !revision) {
          res.status(400).json({ message: 'Send the revision' });
          return undefined;
        }
        if (revision !== engine.revision) {
          res.status(409).json({ message: 'The engine has changed' });
          return undefined;
        }
        return handler(engine, req, res);
      });
    }

    // Changes only the fields that are sent, so an edit never rolls back hours
    // that accrued on other counters or engines in the meantime.
    router.patch(
      '/engines/:path',
      changeRevision((engine, req, res) => {
        const body = req.body || {};
        const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
        const counters = ['runTime', 'runTimeTrip'].filter(has);
        const validName =
          !has('name') || body.name === null || typeof body.name === 'string';
        if (
          (!counters.length && !has('name')) ||
          !validName ||
          !counters.every((key) => isDuration(body[key]))
        ) {
          res.status(400).json({ message: 'Invalid engine data' });
          return undefined;
        }
        // A reset is no edit, so the revision doesn't tell that the trip is new.
        if (has('runTimeTrip') && body.tripId !== engine.tripId) {
          res.status(409).json({ message: 'The trip has changed' });
          return undefined;
        }
        const changes = { revision: newId() };
        if (has('name')) changes.name = cleanName(body.name);
        if (has('runTime')) {
          changes.services = shiftServices(
            engine.services,
            engine.runTime,
            body.runTime,
          );
        }
        if (has('runTime')) changes.runTime = body.runTime;
        if (has('runTimeTrip')) {
          Object.assign(changes, newTrip(body.runTimeTrip));
        }
        return saveEngine(res, engine, changes);
      }),
    );

    router.delete(
      '/engines/:path',
      changeRevision((engine, req, res) => {
        const run = engines;
        const without = (paths) => paths.filter((item) => item !== engine);
        return answerWhenSaved(
          saveChange(new Map(), without),
          () => {
            publishEngines(run);
            res.json({ removed: engine.path });
          },
          () => res.status(500).json({ message: 'Failed to save data' }),
        );
      }),
    );

    /* Service reminders */

    function withService(handler) {
      return changeRevision((engine, req, res) => {
        const service = engine.services.find(
          (item) => item.id === req.params.service,
        );
        if (!service) {
          res.status(404).json({ message: 'Reminder not found' });
          return undefined;
        }
        return handler(service, engine, req, res);
      });
    }

    function invalidService(res) {
      res.status(400).json({ message: 'Invalid service reminder' });
    }

    // For adding reminders, which only the entry sent to Signal K can have.
    const changeReminders = (handler) =>
      changeRevision((engine, req, res) => {
        if (isPublisher(engine)) return handler(engine, req, res);
        res.status(409).json({ message: 'Its other entry has the reminders' });
        return undefined;
      });

    const replaceService = (engine, service, changes) =>
      engine.services.map((item) =>
        item === service ? { ...service, ...changes } : item,
      );

    router.post(
      '/engines/:path/services',
      changeReminders((engine, req, res) => {
        const definition = parseDefinition(req.body);
        const done = parseDone(req.body && req.body.done, engine, Date.now());
        if (!definition || !done || engine.services.length >= MAX_SERVICES) {
          invalidService(res);
          return undefined;
        }
        const id = createId(definition.name, engine.services);
        const services = [
          ...engine.services,
          { id, ...definition, ...newInterval(done) },
        ];
        return saveEngine(res, engine, { services, revision: newId() }, { id });
      }),
    );

    // Changes a reminder and, with `done`, when it was last done.
    router.put(
      '/engines/:path/services/:service',
      withService((service, engine, req, res) => {
        const definition = parseDefinition(req.body);
        const moved = !!definition && !!req.body.done;
        const done = moved
          ? parseDone(req.body.done, engine, Date.now())
          : null;
        if (!definition || (moved && !done)) {
          invalidService(res);
          return undefined;
        }
        // Marking a job done is no edit, so the revision doesn't tell.
        if (moved && req.body.doneId !== service.doneId) {
          res.status(409).json({ message: 'It has changed meanwhile' });
          return undefined;
        }
        return saveEngine(res, engine, {
          revision: newId(),
          services: replaceService(engine, service, {
            ...definition,
            ...(done ? newInterval(done) : {}),
          }),
        });
      }),
    );

    router.delete(
      '/engines/:path/services/:service',
      withService((service, engine, req, res) => {
        const services = engine.services.filter((item) => item !== service);
        const revision = newId();
        const removedAt = new Date().toISOString();
        const removalId = newId();
        const removed = { removalId, service, revision, removedAt };
        return saveEngine(
          res,
          engine,
          { services, revision, removed },
          { removalId },
        );
      }),
    );

    // Puts back the reminder that was just removed, as it was.
    router.post(
      '/engines/:path/services/:service/restore',
      changeReminders((engine, req, res) => {
        const service = restorable(engine);
        if (!service || service.id !== req.params.service) {
          res.status(404).json({ message: 'Nothing to put back' });
          return undefined;
        }
        const services = [...engine.services, service];
        return saveEngine(res, engine, { services, revision: newId() });
      }),
    );

    // Marks a job as done now, at the engine's current hours.
    addEndRoutes(
      '/engines/:path/services/:service',
      'done',
      'doneId',
      (engine, req) => {
        const service = engine.services.find(
          (item) => item.id === req.params.service,
        );
        if (!service) return null;
        const { doneId, doneRunTime, doneOn, lastDone } = service;
        const set = (interval) => ({
          services: replaceService(engine, service, interval),
        });
        return {
          current: doneId,
          last: lastDone,
          end: () =>
            set(
              newInterval(parseDone({}, engine, Date.now()), {
                id: doneId,
                doneRunTime,
                doneOn,
                endedAt: new Date().toISOString(),
              }),
            ),
          takeBack: () =>
            isRecent(lastDone.endedAt)
              ? set(
                  newInterval({
                    doneRunTime: lastDone.doneRunTime,
                    doneOn: lastDone.doneOn,
                  }),
                )
              : null,
        };
      },
    );

    // Original whole-list API, kept for existing integrations. PUT replaces the list
    // with the values as sent; the routes above change one thing at a time.
    const listHours = (req, res) => {
      res.json({
        paths: engines.paths.map((engine) => ({
          path: engine.path,
          name: engine.name,
          runTime: engine.runTime,
          runTimeTrip: engine.runTimeTrip,
          running: engine.running,
          time: engine.time,
        })),
      });
    };
    router.get('/hours', whenLoaded(listHours));
    router.put('/hours', (req, res) => {
      if (!mayWrite(req)) {
        res.status(403).send('Permission denied');
        return;
      }
      const newEngines = req.body;
      const paths = newEngines && newEngines.paths;
      if (
        Array.isArray(paths) &&
        paths.length <= MAX_ENGINES &&
        paths.every(
          (p) =>
            p &&
            typeof p.path === 'string' &&
            VALID_PATH.test(p.path) &&
            Number.isFinite(p.runTime) &&
            p.runTime >= 0 &&
            Number.isFinite(p.runTimeTrip) &&
            p.runTimeTrip >= 0,
        ) &&
        new Set(paths.map((p) => p.path)).size === paths.length
      ) {
        inTurn(res, () => {
          const run = engines;
          const before = [...run.paths];
          // The list doesn't show reminders, so leaving an engine out of it can't
          // mean to remove them.
          const kept = before.filter(
            (item) =>
              item.services.length > 0 &&
              !paths.some((p) => p.path === item.path),
          );
          if (paths.length + kept.length > MAX_ENGINES) {
            res.status(400).send('Too many engines');
            return undefined;
          }
          const edits = new Map();
          const added = [];
          paths.forEach((p) => {
            const engine = before.find((item) => item.path === p.path);
            const { runTime, runTimeTrip } = p;
            if (engine) {
              // Whether and when it ran is for the engine to report. Clients that
              // predate names don't send one: keep what is stored.
              edits.set(engine, {
                runTime,
                // The same trip value leaves the trip, and its undo, alone.
                ...(runTimeTrip === engine.runTimeTrip
                  ? {}
                  : newTrip(runTimeTrip)),
                revision: newId(),
                services: shiftServices(
                  engine.services,
                  engine.runTime,
                  runTime,
                ),
                ...('name' in p ? { name: cleanName(p.name) } : {}),
              });
            } else {
              added.push({
                path: p.path,
                name: cleanName(p.name),
                runTime,
                ...newTrip(runTimeTrip),
                revision: newId(),
                running: false,
                time: Number.isFinite(Date.parse(p.time))
                  ? p.time
                  : new Date().toISOString(),
                services: [],
              });
            }
          });
          // Engines first seen while saving stay, and add to an entry sent for
          // them.
          const arrange = (live) => {
            const seen = live.filter((item) => !before.includes(item));
            const list = { paths: seen };
            mergeStored(
              list,
              added.map((item) => ({ ...item })),
            );
            const all = [
              ...before.filter(
                (item) => edits.has(item) || kept.includes(item),
              ),
              ...list.paths,
            ];
            // In the order sent, then the others.
            const order = new Map(paths.map((p, index) => [p.path, index]));
            const rank = ({ path }) =>
              order.has(path) ? order.get(path) : paths.length;
            return all.sort((a, b) => rank(a) - rank(b));
          };
          return answerWhenSaved(
            saveChange(edits, arrange),
            () => {
              publishEngines(run);
              res.status(200).send('OK');
            },
            () => res.status(500).send('Failed to save data'),
          );
        });
      } else {
        res.status(400).send('Invalid data structure');
      }
    });
  };

  plugin.stop = function stop() {
    if (!started) return stopped; // maybe still saving
    unsubscribes.forEach((f) => f());
    unsubscribes = [];
    clearAllReportTimers();
    clearInterval(serviceTimer);
    serviceTimer = null;
    // The next start sends these again, or clears those that no longer apply.
    notified.forEach((message, path) => notified.set(path, ''));
    reportData = () => {};
    started = false;
    ready = false;
    const data = engines;
    // A change being saved may fail and be taken back. Then try once more. Not
    // through the queue: a new run may have started, and it waits for this.
    stopped = flushWrite()
      .then(() => (unsaved.has(data) ? save(data) : undefined))
      .catch(() => save(data));
    // A server that doesn't wait for this must not crash on it.
    stopped.catch((err) => app.debug(`Last save failed: ${err.message}`));
    engines = { paths: [] };
    lastSeen.clear();
    metaPublished.clear();
    return stopped;
  };

  plugin.schema = {
    type: 'object',
    properties: {
      monitorPath: {
        type: 'string',
        default: 'propulsion.*.revolutions',
        title: 'How to detect a running engine',
        description:
          'Revolutions suits most boats. Choose state if your engine only reports started/stopped. Switching keeps the logged hours.',
        enum: ['propulsion.*.revolutions', 'propulsion.*.state'],
        enumNames: [
          'Engine speed (propulsion.*.revolutions)',
          'Engine state (propulsion.*.state)',
        ],
      },
      updateRate: {
        type: 'integer',
        default: 60,
        minimum: 1,
        title: 'Check engines every (seconds)',
        description: 'The default of 60 is fine for most boats.',
      },
      minReportInterval: {
        type: 'number',
        default: DEFAULT_MIN_REPORT_HOURS,
        minimum: 0,
        maximum: MAX_MIN_REPORT_HOURS,
        title: 'Re-send unchanged hours every (hours)',
        description:
          'Keeps loggers and dashboards supplied while the engine is off. Default 12, 0 turns it off.',
      },
    },
  };

  return plugin;
};
