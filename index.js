const { readFile, writeFile, rename } = require('fs/promises');
const { join } = require('path');
const { version } = require('./package.json');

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
  const MAX_NAME_LENGTH = 40;
  // Accrual is capped at this many sampling periods to absorb a couple of
  // missed updates without counting a long data gap / forward clock jump as
  // continuous runtime.
  const MAX_STEP_PERIODS = 3;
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
  // engines.json exists but couldn't be read, so it may still hold real hours.
  let unreadable = false;
  let started = false;
  let stopped = Promise.resolve(); // the previous run's last save
  let loaded = Promise.resolve(); // settles when the stored engines are in
  let writeTimer = null;
  const metaPublished = new Set();
  // path -> arrival time (ms) of its latest delta in this session.
  const lastSeen = new Map();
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

  // Moves an unreadable engines.json aside, so its hours can still be recovered
  // by hand. If that fails the save after it fails too, and the file stays.
  async function keepUnreadable() {
    if (!unreadable) return;
    try {
      await rename(enginesFile, `${enginesFile}.corrupt-${Date.now()}`);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    unreadable = false;
  }

  async function save(data) {
    await keepUnreadable();
    const tmpFile = `${enginesFile}.tmp`;
    await writeFile(tmpFile, JSON.stringify({ engines: data }), 'utf-8');
    await rename(tmpFile, enginesFile);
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

  // Saves a change to the engines first and applies it once that worked, so a
  // change that can't be saved never shows anywhere. `edits` maps an engine to
  // its new values, `arrange` returns the new list. Time that engines count while
  // the save is pending is added to the values they get.
  function saveChange(edits, arrange = (paths) => paths) {
    const list = engines;
    const start = new Map(
      Array.from(edits.keys(), (engine) => [engine, { ...engine }]),
    );
    const edited = (engine) => {
      const next = { ...engine, ...edits.get(engine) };
      ['runTime', 'runTimeTrip'].forEach((key) => {
        if (edits.has(engine) && key in edits.get(engine)) {
          next[key] += engine[key] - start.get(engine)[key];
        }
      });
      return next;
    };
    return queueSave(async () => {
      await save({ paths: arrange(list.paths).map(edited) });
      edits.forEach((values, engine) => Object.assign(engine, edited(engine)));
      list.paths = arrange(list.paths);
    });
  }

  function scheduleDebouncedWrite() {
    if (!started) return; // stopped: `engines` is empty now
    writeDirty = true;
    if (!writeTimer) {
      writeTimer = setTimeout(() => {
        writeTimer = null;
        if (writeDirty) {
          writeDirty = false;
          writeToPersistentStore(engines).catch((err) =>
            app.debug(`Write error: ${err.message}`),
          );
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

  function sanitizeNumber(val, fallback) {
    return Number.isFinite(val) && val >= 0 ? val : fallback;
  }

  // Returns a trimmed display name, or undefined for "no custom name".
  function sanitizeName(val) {
    if (typeof val !== 'string') return undefined;
    // eslint-disable-next-line no-control-regex
    const name = val.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    return name ? name.slice(0, MAX_NAME_LENGTH) : undefined;
  }

  // The latest trip reset that can still be undone, or null.
  function loadTripReset(val) {
    if (!val || typeof val.id !== 'string') return null;
    if (!Number.isFinite(val.previous) || val.previous < 0) return null;
    return { id: val.id, previous: val.previous };
  }

  // Reads the stored engines, or returns null if the content makes no sense.
  function parseStored(content) {
    let data;
    try {
      data = JSON.parse(content);
    } catch (parseError) {
      app.debug(`Error parsing engines.json: ${parseError.message}`);
      return null;
    }
    if (!data || !data.engines || !Array.isArray(data.engines.paths)) {
      app.debug('Invalid data structure in engines.json');
      return null;
    }
    const stored = data.engines.paths
      // Drop entries whose path doesn't match the propulsion format — an
      // untrusted/corrupt path must not reach GET /hours or the UI.
      .filter((p) => {
        const ok = p && typeof p.path === 'string' && VALID_PATH.test(p.path);
        if (!ok) {
          app.debug(
            `Skipping engine with invalid path: ${JSON.stringify(p && p.path)}`,
          );
        }
        return ok;
      })
      // One entry per path; the first wins, as it did when looking them up.
      .filter((p, i, all) => all.findIndex((q) => q.path === p.path) === i)
      .map((p) => ({
        path: p.path,
        name: sanitizeName(p.name),
        runTime: sanitizeNumber(p.runTime, 0),
        runTimeTrip: sanitizeNumber(p.runTimeTrip, 0),
        tripReset: loadTripReset(p.tripReset),
        running: false, // intentionally non-durable: prevents phantom time accrual across restarts
        time: Number.isFinite(Date.parse(p.time))
          ? p.time
          : new Date().toISOString(),
      }));
    // The user may have switched between revolutions and state since. Carry the
    // engine's hours over instead of starting again from zero, unless it already
    // has an entry of its own under the path that is monitored now.
    stored.forEach((engine) => {
      const match = engine.path.match(MONITORED_PATH);
      const path = match && monitorPath.replace('*', match[1]);
      if (
        path &&
        MONITORED_PATH.test(path) &&
        !stored.some((item) => item.path === path)
      ) {
        app.debug(`${engine.path} is now monitored as ${path}`);
        Object.assign(engine, { path });
      }
    });
    return stored;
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

  function describeEngine(engine) {
    return {
      path: engine.path,
      id: engine.path.split('.')[1],
      name: engine.name || null,
      runTime: engine.runTime,
      runTimeTrip: engine.runTimeTrip,
      running: isRunning(engine),
      lastRun: engine.runTime > 0 ? engine.time : null,
    };
  }

  // Shown next to the plugin in the server's admin UI.
  function updateStatus() {
    if (!started || typeof app.setPluginStatus !== 'function') return;
    const names = engines.paths.map(
      (engine) => engine.name || engine.path.split('.')[1],
    );
    app.setPluginStatus(
      names.length
        ? `Logging hours for ${names.join(', ')}`
        : `Waiting for engine data on ${monitorPath}`,
    );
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
  function armReportTimer(path) {
    clearReportTimer(path);
    if (!minReportIntervalMs) return;
    const timer = setTimeout(() => {
      reportTimers.delete(path);
      const engine = engines.paths.find((item) => item.path === path);
      if (engine) {
        app.debug(`periodic report: ${path}`);
        reportData(engine, { stampNow: true });
      }
    }, minReportIntervalMs);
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
    reportData = function report(engine, { stampNow = false } = {}) {
      const matches = engine.path.match(/^propulsion\.([^.]+)\./);
      if (!matches) {
        app.debug(`Cannot extract engine name from path: ${engine.path}`);
        return;
      }
      if (!isPublisher(engine)) return;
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

    started = true;
    // This run's engines. After a stop, `engines` is a different object.
    const list = engines;
    // A restart must not read the file before the previous run has saved it.
    loaded = stopped
      .catch(() => {})
      .then(() => {
        unreadable = false;
        return readFile(enginesFile, 'utf-8');
      })
      .then((content) => {
        const stored = parseStored(content);
        unreadable = !stored;
        if (stored) mergeStored(list, stored);
      })
      .catch((error) => {
        if (error.code === 'ENOENT') {
          app.debug('No engines file found, starting fresh');
        } else {
          app.debug(`Error reading engines file: ${error.message}`);
          unreadable = true;
        }
      })
      .then(() => {
        if (engines !== list) return; // stopped meanwhile
        app.debug(`Number of engines: ${list.paths.length}`);
        app.debug(JSON.stringify(list.paths));
        list.paths.forEach((engine) => reportData(engine));
        updateStatus();
      });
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
              // Shape new engines like loaded ones (default running/time).
              // sanitizeNumber is omitted here: the counters start at literal 0
              // and only ever grow by the clamped, finite elapsedSeconds below.
              engine = {
                path: v.path,
                runTime: 0,
                runTimeTrip: 0,
                running: false,
                time: new Date().toISOString(),
              };
              engines.paths.push(engine);
            }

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
            }
            if (isNew) updateStatus();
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
    function publishEngines() {
      const keep = new Set(engines.paths.map((engine) => engine.path));
      Array.from(reportTimers.keys())
        .filter((path) => !keep.has(path))
        .forEach(clearReportTimer);
      // Stamped with now: the values are current, while engine.time is when the
      // engine last ran.
      engines.paths.forEach((engine) => reportData(engine, { stampNow: true }));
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
          done();
          updateStatus();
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
          res.json({ ...reply, engine: describeEngine(engine) });
        },
        () => res.status(500).json({ message: 'Failed to save data' }),
      );
    }

    const isDuration = (val) => Number.isFinite(val) && val >= 0;

    access('readonly').get('/engines', async (req, res) => {
      await loaded;
      const mode =
        typeof app.getSelfPath === 'function'
          ? app.getSelfPath('environment.mode.value')
          : null;
      res.json({
        version,
        monitorPath,
        updateRate: staleAfterMs / MAX_STEP_PERIODS / 1000,
        mode: mode === 'day' || mode === 'night' ? mode : null,
        engines: engines.paths.map(describeEngine),
      });
    });

    const isResetId = (val) =>
      typeof val === 'string' && val.length > 0 && val.length <= 64;

    // Sets the trip counter. Everyday action, so it only needs write access. With
    // an `id` the change can be undone, even if its answer never arrived.
    access('readwrite').put(
      '/engines/:path/trip',
      changeEngine((engine, req, res) => {
        const { runTime, id } = req.body || {};
        if (!isDuration(runTime) || (id !== undefined && !isResetId(id))) {
          res.status(400).json({ message: 'Send seconds >= 0' });
          return undefined;
        }
        const last = engine.tripReset;
        if (id && last && last.id === id) {
          // The same request again, repeated by a browser or a proxy.
          res.json({ previous: last.previous, engine: describeEngine(engine) });
          return undefined;
        }
        const previous = engine.runTimeTrip;
        return saveEngine(
          res,
          engine,
          { runTimeTrip: runTime, tripReset: id ? { id, previous } : null },
          { previous },
        );
      }),
    );

    // Undoes the trip reset with this id, keeping time counted since. Answers
    // `undone: false` if it never happened or the trip was changed after it.
    access('readwrite').post(
      '/engines/:path/trip/undo',
      changeEngine((engine, req, res) => {
        const id = req.body && req.body.id;
        if (!isResetId(id)) {
          res.status(400).json({ message: 'Send the id of the reset' });
          return undefined;
        }
        const last = engine.tripReset;
        const runTimeTrip = last && engine.runTimeTrip + last.previous;
        if (!last || last.id !== id || !isDuration(runTimeTrip)) {
          res.json({ undone: false, engine: describeEngine(engine) });
          return undefined;
        }
        return saveEngine(
          res,
          engine,
          { runTimeTrip, tripReset: null },
          { undone: true },
        );
      }),
    );

    // Changes only the fields that are sent, so an edit never rolls back hours
    // that accrued on other counters or engines in the meantime.
    router.patch(
      '/engines/:path',
      changeEngine((engine, req, res) => {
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
        const changes = {};
        if (has('name')) changes.name = sanitizeName(body.name);
        counters.forEach((key) => {
          changes[key] = body[key];
        });
        if (has('runTimeTrip')) changes.tripReset = null;
        return saveEngine(res, engine, changes);
      }),
    );

    router.delete(
      '/engines/:path',
      changeEngine((engine, req, res) => {
        const without = (paths) => paths.filter((item) => item !== engine);
        return answerWhenSaved(
          saveChange(new Map(), without),
          () => {
            publishEngines();
            res.json({ removed: engine.path });
          },
          () => res.status(500).json({ message: 'Failed to save data' }),
        );
      }),
    );

    // Original whole-list API, kept for existing integrations.
    router.get('/hours', (req, res) => {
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
    });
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
          const before = [...engines.paths];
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
                runTimeTrip,
                tripReset: null,
                ...('name' in p ? { name: sanitizeName(p.name) } : {}),
              });
            } else {
              added.push({
                path: p.path,
                name: sanitizeName(p.name),
                runTime,
                runTimeTrip,
                running: false,
                time: Number.isFinite(Date.parse(p.time))
                  ? p.time
                  : new Date().toISOString(),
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
            const kept = [
              ...before.filter((item) => edits.has(item)),
              ...list.paths,
            ];
            // In the order sent, then the ones first seen meanwhile.
            const order = new Map(paths.map((p, index) => [p.path, index]));
            const rank = ({ path }) =>
              order.has(path) ? order.get(path) : paths.length;
            return kept.sort((a, b) => rank(a) - rank(b));
          };
          return answerWhenSaved(
            saveChange(edits, arrange),
            () => {
              publishEngines();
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
    reportData = () => {};
    started = false;
    const data = engines;
    // A change being saved may fail and be taken back. Then try once more. Not
    // through the queue: a new run may have started, and it waits for this.
    stopped = flushWrite().catch(() => save(data));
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
