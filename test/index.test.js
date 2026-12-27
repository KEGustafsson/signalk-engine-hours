const { strict: assert } = require('assert');
const sinon = require('sinon');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { dayOf } = require('../lib/dates');
const { version } = require('../package.json');
const createPlugin = require('../index');

describe('signalk-engine-hours plugin', function () {
  let app;
  let plugin;
  let deltaCallback;
  let errorCallback;
  let tmpDir;
  const defaultOptions = {
    updateRate: 60,
    monitorPath: 'propulsion.*.revolutions',
  };

  const BASE_TIME = '2024-06-01T00:00:00.000Z';
  const baseMs = Date.parse(BASE_TIME);

  function ts(offsetSec) {
    return new Date(baseMs + offsetSec * 1000).toISOString();
  }

  function makeDelta(pathStr, value, timestamp) {
    return {
      updates: [
        {
          timestamp: timestamp || new Date().toISOString(),
          values: [{ path: pathStr, value }],
        },
      ],
    };
  }

  function fakeRouter(routes) {
    const router = {};
    ['get', 'put', 'post', 'patch', 'delete'].forEach((method) => {
      router[method] = (route, handler) => {
        routes[`${method.toUpperCase()} ${route}`] = handler;
      };
    });
    return router;
  }

  // Starts the plugin and waits until the stored hours are in.
  async function start(options) {
    plugin.start(options);
    const routes = {};
    plugin.registerWithRouter(fakeRouter(routes));
    await new Promise((json) => {
      routes['GET /engines']({}, { json });
    });
  }

  beforeEach(async function () {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-engine-test-'));
    deltaCallback = null;
    errorCallback = null;

    app = {
      selfId: 'urn:mrn:imo:mmsi:123456789',
      debug: sinon.stub(),
      handleMessage: sinon.stub(),
      emit: sinon.stub(),
      getDataDirPath: () => tmpDir,
      getSelfPath: sinon.stub().returns(null),
      subscriptionmanager: {
        subscribe: sinon.stub().callsFake((subscription, unsubs, errCb, cb) => {
          errorCallback = errCb;
          deltaCallback = cb;
          unsubs.push(sinon.stub());
        }),
      },
    };

    plugin = createPlugin(app);
  });

  afterEach(async function () {
    if (plugin) {
      plugin.stop();
    }
    // Allow pending async ops to settle
    await new Promise((r) => setTimeout(r, 50));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe('plugin metadata', function () {
    it('should have correct id, name, and description', function () {
      assert.equal(plugin.id, 'signalk-engine-hours');
      assert.equal(plugin.name, 'SignalK Engine Hours Logger');
      assert.ok(plugin.description.length > 0);
    });

    it('should have a valid schema with monitorPath and updateRate', function () {
      assert.equal(plugin.schema.type, 'object');
      assert.ok(plugin.schema.properties.monitorPath);
      assert.ok(plugin.schema.properties.updateRate);
      assert.deepEqual(plugin.schema.properties.monitorPath.enum, [
        'propulsion.*.revolutions',
        'propulsion.*.state',
      ]);
      assert.equal(plugin.schema.properties.updateRate.default, 60);
      assert.equal(plugin.schema.properties.updateRate.minimum, 1);
      assert.equal(plugin.schema.properties.minReportInterval.default, 12);
      assert.equal(plugin.schema.properties.minReportInterval.minimum, 0);
    });
  });

  describe('plugin.start', function () {
    it('should subscribe to the correct path and period', async function () {
      await start(defaultOptions);
      const call = app.subscriptionmanager.subscribe.getCall(0);
      const subscription = call.args[0];
      assert.equal(subscription.context, 'vessels.self');
      assert.equal(subscription.subscribe[0].path, 'propulsion.*.revolutions');
      assert.equal(subscription.subscribe[0].period, 60000);
    });

    it('should use custom monitorPath from options', async function () {
      await start({ updateRate: 60, monitorPath: 'propulsion.*.state' });
      const call = app.subscriptionmanager.subscribe.getCall(0);
      assert.equal(call.args[0].subscribe[0].path, 'propulsion.*.state');
    });

    it('should default updateRate to 60 when not provided', async function () {
      await start({ monitorPath: 'propulsion.*.revolutions' });
      const call = app.subscriptionmanager.subscribe.getCall(0);
      assert.equal(call.args[0].subscribe[0].period, 60000);

      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(60)));
      const msg = app.handleMessage.lastCall.args[1];
      assert.equal(msg.updates[0].values[0].value, 60);
    });

    it('should load existing engines from file on start', async function () {
      const existingData = {
        engines: {
          paths: [
            {
              path: 'propulsion.main.revolutions',
              runTime: 3600,
              runTimeTrip: 1800,
              time: '2024-01-01T00:00:00.000Z',
            },
          ],
        },
      };
      await fs.writeFile(
        path.join(tmpDir, 'engines.json'),
        JSON.stringify(existingData),
      );

      await start(defaultOptions);
      // Wait for async file read
      await new Promise((r) => setTimeout(r, 100));

      assert.ok(app.handleMessage.called);
      const msg = app.handleMessage.getCall(0).args[1];
      assert.equal(msg.updates[0].values[0].value, 3600);
      assert.equal(msg.updates[0].values[1].value, 1800);
    });

    it('should handle missing engines file gracefully', async function () {
      await start(defaultOptions);
      await new Promise((r) => setTimeout(r, 100));

      assert.ok(app.debug.calledWith('No engines file found, starting fresh'));
    });

    it('should handle corrupted JSON in engines file', async function () {
      await fs.writeFile(
        path.join(tmpDir, 'engines.json'),
        'not valid json{{{',
      );

      await start(defaultOptions);
      await new Promise((r) => setTimeout(r, 100));

      assert.ok(app.debug.calledWithMatch(/Error parsing engines.json/));
    });

    it('should handle invalid data structure in engines file', async function () {
      await fs.writeFile(
        path.join(tmpDir, 'engines.json'),
        JSON.stringify({ foo: 'bar' }),
      );

      await start(defaultOptions);
      await new Promise((r) => setTimeout(r, 100));

      assert.ok(app.debug.calledWith('Invalid data structure in engines.json'));
    });

    it('should handle engines file with non-array paths', async function () {
      await fs.writeFile(
        path.join(tmpDir, 'engines.json'),
        JSON.stringify({ engines: { paths: 'not-array' } }),
      );

      await start(defaultOptions);
      await new Promise((r) => setTimeout(r, 100));

      assert.ok(app.debug.calledWith('Invalid data structure in engines.json'));
    });

    it('should handle engines file with empty paths array', async function () {
      await fs.writeFile(
        path.join(tmpDir, 'engines.json'),
        JSON.stringify({ engines: { paths: [] } }),
      );

      await start(defaultOptions);
      await new Promise((r) => setTimeout(r, 100));

      assert.ok(app.debug.calledWith('Number of engines: 0'));
      assert.ok(!app.handleMessage.called);
    });

    it('should sanitize NaN/negative values loaded from file', async function () {
      const badData = {
        engines: {
          paths: [
            {
              path: 'propulsion.main.revolutions',
              runTime: NaN,
              runTimeTrip: -100,
              time: '2024-01-01T00:00:00.000Z',
            },
          ],
        },
      };
      await fs.writeFile(
        path.join(tmpDir, 'engines.json'),
        JSON.stringify(badData),
      );

      await start(defaultOptions);
      await new Promise((r) => setTimeout(r, 100));

      const msg = app.handleMessage.getCall(0).args[1];
      assert.equal(msg.updates[0].values[0].value, 0);
      assert.equal(msg.updates[0].values[1].value, 0);
    });
  });

  describe('delta handling', function () {
    beforeEach(async function () {
      await start(defaultOptions);
    });

    it('should register a new engine on first delta without accruing time', function () {
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));

      assert.ok(app.handleMessage.called);
      const msg = app.handleMessage.getCall(0).args[1];
      const values = msg.updates[0].values;
      assert.equal(values[0].path, 'propulsion.main.runTime');
      assert.equal(values[0].value, 0);
      assert.equal(values[1].path, 'propulsion.main.runTimeTrip');
      assert.equal(values[1].value, 0);
    });

    it('should accumulate time on subsequent deltas', function () {
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 200, ts(60)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 150, ts(120)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 150, ts(180)));

      // 4 deltas spaced 60s apart -> 3 spans of 60s = 180s
      const lastCall = app.handleMessage.lastCall.args[1];
      assert.equal(lastCall.updates[0].values[0].value, 180);
      assert.equal(lastCall.updates[0].values[1].value, 180);
    });

    it('should not accumulate time when value is 0 (engine stopped)', function () {
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(60)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(120)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 0, ts(180)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 0, ts(240)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 0, ts(300)));

      // Spans where prev was running: 0->60, 60->120, 120->180 (engine stops at end)
      // = 3 * 60 = 180s. Spans 180->240 and 240->300 do not accrue (prev !running).
      const calls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].values);
      const lastMsg = calls[calls.length - 1].args[1];
      assert.equal(lastMsg.updates[0].values[0].value, 180);
    });

    it('should still report data when value is 0 (just no accumulation)', function () {
      deltaCallback(makeDelta('propulsion.main.revolutions', 0, ts(0)));

      const calls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].values);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].args[1].updates[0].values[0].value, 0);
    });

    it('should not accumulate time for non-"started" state values', async function () {
      plugin.stop();
      await start({ updateRate: 30, monitorPath: 'propulsion.*.state' });

      deltaCallback(makeDelta('propulsion.port.state', 'started', ts(0)));
      deltaCallback(makeDelta('propulsion.port.state', 'started', ts(30)));
      deltaCallback(makeDelta('propulsion.port.state', 'stopped', ts(60)));
      deltaCallback(makeDelta('propulsion.port.state', 'standby', ts(90)));

      const calls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].values);
      const lastMsg = calls[calls.length - 1].args[1];
      // started->started: 30s accrue, started->stopped: 30s accrue, stopped->standby: no accrue
      assert.equal(lastMsg.updates[0].values[0].value, 60);
    });

    it('should handle state-based monitoring (value = "started")', async function () {
      plugin.stop();
      await start({ updateRate: 30, monitorPath: 'propulsion.*.state' });

      deltaCallback(makeDelta('propulsion.port.state', 'started', ts(0)));
      deltaCallback(makeDelta('propulsion.port.state', 'started', ts(30)));

      const msg = app.handleMessage.lastCall.args[1];
      assert.equal(msg.updates[0].values[0].path, 'propulsion.port.runTime');
      assert.equal(msg.updates[0].values[0].value, 30);
    });

    it('should not accumulate time for negative values', function () {
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(60)));
      deltaCallback(makeDelta('propulsion.main.revolutions', -50, ts(120)));
      deltaCallback(makeDelta('propulsion.main.revolutions', -50, ts(180)));
      deltaCallback(makeDelta('propulsion.main.revolutions', -50, ts(240)));

      // Spans where prev was running: 0->60, 60->120 (engine becomes !running at -50)
      // = 2 * 60 = 120s. Spans 120->180, 180->240 do not accrue (prev !running).
      const calls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].values);
      const lastMsg = calls[calls.length - 1].args[1];
      assert.equal(lastMsg.updates[0].values[0].value, 120);
    });

    it('should track multiple engines independently', function () {
      deltaCallback(makeDelta('propulsion.port.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.starboard.revolutions', 200, ts(0)));
      deltaCallback(makeDelta('propulsion.port.revolutions', 150, ts(60)));
      deltaCallback(makeDelta('propulsion.starboard.revolutions', 250, ts(60)));
      deltaCallback(makeDelta('propulsion.port.revolutions', 200, ts(120)));

      // port: 3 deltas, 2 spans -> 120s
      // starboard: 2 deltas, 1 span -> 60s
      const calls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].values);

      const portCalls = calls.filter(
        (c) =>
          c.args[1].updates[0].values[0].path === 'propulsion.port.runTime',
      );
      const starboardCalls = calls.filter(
        (c) =>
          c.args[1].updates[0].values[0].path ===
          'propulsion.starboard.runTime',
      );

      assert.equal(
        portCalls[portCalls.length - 1].args[1].updates[0].values[0].value,
        120,
      );
      assert.equal(
        starboardCalls[starboardCalls.length - 1].args[1].updates[0].values[0]
          .value,
        60,
      );
    });

    it('should skip deltas with no updates', function () {
      deltaCallback({});
      deltaCallback({ updates: null });
      assert.ok(!app.handleMessage.called);
    });

    it('should skip updates with no values', function () {
      deltaCallback({ updates: [{}] });
      deltaCallback({ updates: [{ values: null }] });
      assert.ok(!app.handleMessage.called);
    });

    it('should skip paths that do not match the propulsion contract', function () {
      deltaCallback(makeDelta('invalidpath', 100));

      // Rejected at the path-validation gate before any engine is created.
      assert.ok(app.debug.calledWithMatch(/Skipping delta with invalid path/));
      // handleMessage should not be called for data (meta check won't happen either)
      const dataCalls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].values);
      assert.equal(dataCalls.length, 0);
    });

    it('should emit connectionwrite via setImmediate after reporting', function (done) {
      deltaCallback(makeDelta('propulsion.main.revolutions', 100));

      // connectionwrite is emitted via setImmediate, so check on next tick
      setImmediate(() => {
        assert.ok(
          app.emit.calledWith('connectionwrite', { providerId: plugin.id }),
        );
        done();
      });
    });
  });

  describe('subscription error handling', function () {
    it('should log subscription errors via debug', async function () {
      await start(defaultOptions);
      errorCallback('test subscription error');

      assert.ok(app.debug.calledWith('Error: test subscription error'));
    });
  });

  describe('meta publication', function () {
    beforeEach(async function () {
      await start(defaultOptions);
    });

    it('should publish meta with units on first report', function () {
      deltaCallback(makeDelta('propulsion.main.revolutions', 100));

      const metaCalls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].meta);
      assert.equal(metaCalls.length, 1);

      const meta = metaCalls[0].args[1].updates[0].meta;
      assert.equal(meta.length, 2);
      assert.equal(meta[0].path, 'propulsion.main.runTime');
      assert.deepEqual(meta[0].value, { units: 's' });
      assert.equal(meta[1].path, 'propulsion.main.runTimeTrip');
      assert.deepEqual(meta[1].value, { units: 's' });
    });

    it('should not publish meta again for same engine', function () {
      deltaCallback(makeDelta('propulsion.main.revolutions', 100));
      deltaCallback(makeDelta('propulsion.main.revolutions', 200));

      const metaCalls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].meta);
      assert.equal(metaCalls.length, 1);
    });

    it('should publish meta separately for each engine', function () {
      deltaCallback(makeDelta('propulsion.port.revolutions', 100));
      deltaCallback(makeDelta('propulsion.starboard.revolutions', 100));

      const metaCalls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].meta);
      assert.equal(metaCalls.length, 2);
    });

    it('should skip meta if already present in SignalK', function () {
      app.getSelfPath
        .withArgs('propulsion.main.runTime.meta')
        .returns({ units: 's' })
        .withArgs('propulsion.main.runTimeTrip.meta')
        .returns({ units: 's' });

      deltaCallback(makeDelta('propulsion.main.revolutions', 100));

      const metaCalls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].meta);
      assert.equal(metaCalls.length, 0);
    });
  });

  describe('persistence', function () {
    it('should write engines to disk after debounce', async function () {
      await start(defaultOptions);
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(60)));

      // Force flush
      plugin.stop();
      await new Promise((r) => setTimeout(r, 200));

      const content = await fs.readFile(
        path.join(tmpDir, 'engines.json'),
        'utf-8',
      );
      const data = JSON.parse(content);
      assert.ok(data.engines);
      assert.ok(data.engines.paths);
      assert.equal(data.engines.paths.length, 1);
      assert.equal(data.engines.paths[0].path, 'propulsion.main.revolutions');
      assert.equal(data.engines.paths[0].runTime, 60);
    });

    it('should not leave temp files after write', async function () {
      await start(defaultOptions);
      deltaCallback(makeDelta('propulsion.main.revolutions', 100));

      plugin.stop();
      await new Promise((r) => setTimeout(r, 200));

      const files = await fs.readdir(tmpDir);
      assert.ok(!files.includes('engines.json.tmp'));
      assert.ok(files.includes('engines.json'));
    });

    it('should not accrue time across a restart when engine was running', async function () {
      // Engine is running at stop time; saved with running:true in file.
      // On reload, running must be reset to false so the gap between
      // plugin stop and restart does not inflate the counter.
      await start(defaultOptions);
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(60)));

      // Stop while engine is still "running" — persists running:true
      await plugin.stop();

      // Manually patch the saved file to set running:true (as the old code would have done)
      const filePath = path.join(tmpDir, 'engines.json');
      const saved = JSON.parse(await fs.readFile(filePath, 'utf-8'));
      saved.engines.paths[0].running = true;
      // Simulate 1 hour of server downtime by backdating the saved timestamp
      saved.engines.paths[0].time = ts(-3600);
      await fs.writeFile(filePath, JSON.stringify(saved));

      // Restart plugin
      plugin = createPlugin(app);
      await start(defaultOptions);
      await new Promise((r) => setTimeout(r, 100));

      // First delta after restart — must NOT add 3600s of phantom time
      app.handleMessage.resetHistory();
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(3660)));

      const msg = app.handleMessage.lastCall.args[1];
      const runTime = msg.updates[0].values[0].value;
      // Should still be ~60s (from before restart), not 3660s+
      assert.ok(runTime <= 60, `Expected runTime <= 60 but got ${runTime}`);
    });

    it('should debounce multiple rapid updates into one write', async function () {
      await start(defaultOptions);
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 200, ts(60)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 300, ts(120)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 300, ts(180)));

      // Flush writes and wait for completion
      plugin.stop();
      await new Promise((r) => setTimeout(r, 200));

      // Verify the file has the final accumulated value (3 spans x 60s = 180s),
      // proving all updates were coalesced into one write
      const content = await fs.readFile(
        path.join(tmpDir, 'engines.json'),
        'utf-8',
      );
      const data = JSON.parse(content);
      assert.equal(data.engines.paths[0].runTime, 180);
    });
  });

  describe('REST API', function () {
    let routes;

    beforeEach(async function () {
      routes = {};
      const router = fakeRouter(routes);
      await start(defaultOptions);
      plugin.registerWithRouter(router);
    });

    it('should register GET and PUT /hours routes', function () {
      assert.ok(routes['GET /hours']);
      assert.ok(routes['PUT /hours']);
    });

    it('never shows or publishes totals before the stored hours are in', async function () {
      const main = 'propulsion.main.revolutions';
      deltaCallback(makeDelta(main, 100, ts(0)));
      deltaCallback(makeDelta(main, 100, ts(60)));
      plugin.stop();
      app.handleMessage.resetHistory();
      plugin.start(defaultOptions);
      deltaCallback(makeDelta(main, 100, ts(120)));
      deltaCallback(makeDelta(main, 100, ts(180)));
      const list = (route) =>
        new Promise((json) => {
          routes[route]({}, { json });
        });
      const [hours, { engines }] = await Promise.all([
        list('GET /hours'),
        list('GET /engines'),
      ]);
      assert.equal(hours.paths[0].runTime, 120);
      assert.equal(engines[0].runTime, 120);
      const totals = app.handleMessage
        .getCalls()
        .flatMap((c) => c.args[1].updates[0].values || [])
        .filter((v) => v.path === 'propulsion.main.runTime')
        .map((v) => v.value);
      assert.deepEqual(totals, [120]);
    });

    it('leaves publishing to the next run if restarted during a save', async function () {
      const main = 'propulsion.main.revolutions';
      deltaCallback(makeDelta(main, 100, ts(0)));
      deltaCallback(makeDelta(main, 100, ts(60)));
      const saved = new Promise((send) => {
        const res = { status: () => res, send };
        routes['PUT /hours'](
          { body: { paths: [{ path: main, runTime: 500, runTimeTrip: 5 }] } },
          res,
        );
      });
      await Promise.resolve();
      await Promise.resolve();
      plugin.stop();
      plugin.start(defaultOptions);
      deltaCallback(makeDelta(main, 100, ts(120)));
      deltaCallback(makeDelta(main, 100, ts(180)));
      app.handleMessage.resetHistory();
      assert.equal(await saved, 'OK');
      await new Promise((json) => {
        routes['GET /engines']({}, { json });
      });
      const totals = app.handleMessage
        .getCalls()
        .flatMap((c) => c.args[1].updates[0].values || [])
        .filter((v) => v.path === 'propulsion.main.runTime')
        .map((v) => v.value);
      assert.deepEqual(totals, [560]);
    });

    it('GET /hours should return current engines data', async function () {
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(60)));

      const res = {
        json: sinon.stub(),
      };
      await routes['GET /hours']({}, res);

      assert.ok(res.json.called);
      const data = res.json.getCall(0).args[0];
      assert.equal(data.paths.length, 1);
      assert.equal(data.paths[0].runTime, 60);
    });

    it('PUT /hours should update engines with valid data', async function () {
      const req = {
        body: {
          paths: [
            {
              path: 'propulsion.main.revolutions',
              runTime: 7200,
              runTimeTrip: 3600,
              time: '2024-06-01T00:00:00.000Z',
            },
          ],
        },
      };
      const res = {
        status: sinon.stub().returnsThis(),
        send: sinon.stub(),
      };

      routes['PUT /hours'](req, res);
      await new Promise((r) => setTimeout(r, 200));

      assert.ok(res.status.calledWith(200));
      assert.ok(res.send.calledWith('OK'));

      // Verify GET returns updated data
      const getRes = { json: sinon.stub() };
      await routes['GET /hours']({}, getRes);
      const data = getRes.json.getCall(0).args[0];
      assert.equal(data.paths[0].runTime, 7200);
    });

    it('PUT /hours should reject invalid data (missing paths)', function () {
      const req = { body: { foo: 'bar' } };
      const res = {
        status: sinon.stub().returnsThis(),
        send: sinon.stub(),
      };
      routes['PUT /hours'](req, res);
      assert.ok(res.status.calledWith(400));
    });

    it('PUT /hours should reject non-array paths', function () {
      const req = { body: { paths: 'not-an-array' } };
      const res = {
        status: sinon.stub().returnsThis(),
        send: sinon.stub(),
      };
      routes['PUT /hours'](req, res);
      assert.ok(res.status.calledWith(400));
    });

    it('PUT /hours should reject paths with wrong types', function () {
      const req = {
        body: {
          paths: [{ path: 123, runTime: 'not-a-number', runTimeTrip: 0 }],
        },
      };
      const res = {
        status: sinon.stub().returnsThis(),
        send: sinon.stub(),
      };
      routes['PUT /hours'](req, res);
      assert.ok(res.status.calledWith(400));
    });

    it('PUT /hours should reject NaN values', function () {
      const req = {
        body: {
          paths: [
            {
              path: 'propulsion.main.revolutions',
              runTime: NaN,
              runTimeTrip: 0,
            },
          ],
        },
      };
      const res = {
        status: sinon.stub().returnsThis(),
        send: sinon.stub(),
      };
      routes['PUT /hours'](req, res);
      assert.ok(res.status.calledWith(400));
    });

    it('PUT /hours should reject negative values', function () {
      const req = {
        body: {
          paths: [
            {
              path: 'propulsion.main.revolutions',
              runTime: -100,
              runTimeTrip: 0,
            },
          ],
        },
      };
      const res = {
        status: sinon.stub().returnsThis(),
        send: sinon.stub(),
      };
      routes['PUT /hours'](req, res);
      assert.ok(res.status.calledWith(400));
    });

    it('PUT /hours should reject invalid path format', function () {
      const req = {
        body: {
          paths: [{ path: '../../etc/passwd', runTime: 100, runTimeTrip: 0 }],
        },
      };
      const res = {
        status: sinon.stub().returnsThis(),
        send: sinon.stub(),
      };
      routes['PUT /hours'](req, res);
      assert.ok(res.status.calledWith(400));
    });

    it('PUT /hours should reject invalid time string', async function () {
      const req = {
        body: {
          paths: [
            {
              path: 'propulsion.main.revolutions',
              runTime: 100,
              runTimeTrip: 50,
              time: 'not-a-date',
            },
          ],
        },
      };
      const res = {
        status: sinon.stub().returnsThis(),
        send: sinon.stub(),
      };
      routes['PUT /hours'](req, res);
      await new Promise((r) => setTimeout(r, 200));

      // Should still accept but replace with valid ISO timestamp
      assert.ok(res.status.calledWith(200));
      const getRes = { json: sinon.stub() };
      await routes['GET /hours']({}, getRes);
      const data = getRes.json.getCall(0).args[0];
      assert.ok(!Number.isNaN(Date.parse(data.paths[0].time)));
    });

    it('PUT /hours should sanitize input (strip extra properties)', async function () {
      const req = {
        body: {
          paths: [
            {
              path: 'propulsion.main.revolutions',
              runTime: 100,
              runTimeTrip: 50,
              malicious: '<script>alert("xss")</script>',
            },
          ],
        },
      };
      const res = {
        status: sinon.stub().returnsThis(),
        send: sinon.stub(),
      };
      routes['PUT /hours'](req, res);
      await new Promise((r) => setTimeout(r, 200));

      const getRes = { json: sinon.stub() };
      await routes['GET /hours']({}, getRes);
      const data = getRes.json.getCall(0).args[0];
      assert.equal(data.paths[0].malicious, undefined);
    });

    it('PUT /hours should respond 500 on write failure', async function () {
      // Make the write fail by removing the temp directory
      await fs.rm(tmpDir, { recursive: true, force: true });

      const req = {
        body: {
          paths: [
            {
              path: 'propulsion.main.revolutions',
              runTime: 100,
              runTimeTrip: 50,
            },
          ],
        },
      };
      const res = {
        status: sinon.stub().returnsThis(),
        send: sinon.stub(),
      };
      routes['PUT /hours'](req, res);
      await new Promise((r) => setTimeout(r, 300));

      assert.ok(res.status.calledWith(500));
      assert.ok(res.send.calledWith('Failed to save data'));

      // Recreate tmpDir so afterEach cleanup works
      await fs.mkdir(tmpDir, { recursive: true });
    });
  });

  describe('plugin.stop', function () {
    it('should unsubscribe all subscriptions', async function () {
      await start(defaultOptions);
      const unsub = app.subscriptionmanager.subscribe.getCall(0).args[1][0];
      plugin.stop();
      assert.ok(unsub.called);
    });

    it('should reset engines to empty state', async function () {
      await start(defaultOptions);
      deltaCallback(makeDelta('propulsion.main.revolutions', 100));
      plugin.stop();

      // An empty list could be sent back later and remove every engine
      const localRoutes = {};
      plugin.registerWithRouter(fakeRouter(localRoutes));
      const res = { status: sinon.stub().returnsThis(), json: sinon.stub() };
      await localRoutes['GET /hours']({}, res);
      sinon.assert.calledWith(res.status, 503);
      assert.equal(res.json.getCall(0).args[0].paths, undefined);
    });

    it('should flush pending writes before resetting', async function () {
      await start(defaultOptions);
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(60)));
      const flushed = plugin.stop();
      await flushed;

      const content = await fs.readFile(
        path.join(tmpDir, 'engines.json'),
        'utf-8',
      );
      const data = JSON.parse(content);
      assert.equal(data.engines.paths[0].runTime, 60);
    });

    it('should clear meta cache so meta is re-published on restart', async function () {
      await start(defaultOptions);
      deltaCallback(makeDelta('propulsion.main.revolutions', 100));
      plugin.stop();
      app.handleMessage.resetHistory();

      // Restart
      await start(defaultOptions);
      deltaCallback(makeDelta('propulsion.main.revolutions', 100));

      const metaCalls = app.handleMessage
        .getCalls()
        .filter((c) => c.args[1].updates[0].meta);
      assert.equal(metaCalls.length, 1);
    });

    it('should return a promise from stop', async function () {
      await start(defaultOptions);
      deltaCallback(makeDelta('propulsion.main.revolutions', 100));
      const result = plugin.stop();
      assert.ok(result && typeof result.then === 'function');
    });
  });

  describe('code review regression fixes', function () {
    let routes;

    function registerRoutes() {
      routes = {};
      plugin.registerWithRouter(fakeRouter(routes));
    }

    async function getEngines() {
      const res = { json: sinon.stub() };
      await routes['GET /hours']({}, res);
      return res.json.getCall(0).args[0];
    }

    function validPutReq() {
      return {
        body: {
          paths: [
            {
              path: 'propulsion.main.revolutions',
              runTime: 100,
              runTimeTrip: 0,
            },
          ],
        },
      };
    }

    describe('accrual clamping', function () {
      beforeEach(async function () {
        // updateRate 60 -> max step is 3 sampling periods = 180s
        await start(defaultOptions);
        registerRoutes();
      });

      it('caps a long data gap so a dropout is not counted as runtime', async function () {
        deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
        deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(3600)));
        // A 1-hour gap while "running" must clamp to 180s, not 3600s.
        assert.equal((await getEngines()).paths[0].runTime, 180);
      });

      it('never accrues negative time on a backward timestamp', async function () {
        deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
        deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(60)));
        deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(30)));
        // Backward step contributes 0, not a negative span.
        assert.equal((await getEngines()).paths[0].runTime, 60);
      });
    });

    describe('file load validation', function () {
      it('drops engines whose path is not a valid propulsion path', async function () {
        const existingData = {
          engines: {
            paths: [
              {
                path: 'propulsion.main.revolutions',
                runTime: 3600,
                runTimeTrip: 0,
                time: BASE_TIME,
              },
              {
                path: '<img src=x onerror=alert(1)>',
                runTime: 100,
                runTimeTrip: 0,
                time: BASE_TIME,
              },
              { path: 123, runTime: 100, runTimeTrip: 0, time: BASE_TIME },
            ],
          },
        };
        await fs.writeFile(
          path.join(tmpDir, 'engines.json'),
          JSON.stringify(existingData),
        );

        await start(defaultOptions);
        await new Promise((r) => setTimeout(r, 100));
        registerRoutes();

        const data = await getEngines();
        assert.equal(data.paths.length, 1);
        assert.equal(data.paths[0].path, 'propulsion.main.revolutions');
      });
    });

    describe('live delta validation', function () {
      beforeEach(async function () {
        await start(defaultOptions);
        registerRoutes();
      });

      it('ignores deltas whose path is not a valid propulsion path', async function () {
        deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
        deltaCallback(makeDelta('not a valid path', 100, ts(0)));
        deltaCallback(makeDelta('<img src=x onerror=alert(1)>', 100, ts(0)));

        const data = await getEngines();
        assert.equal(data.paths.length, 1);
        assert.equal(data.paths[0].path, 'propulsion.main.revolutions');
      });
    });

    describe('PUT /hours authorization', function () {
      beforeEach(async function () {
        await start(defaultOptions);
        registerRoutes();
      });

      it('returns 403 when the security strategy denies the write', function () {
        app.securityStrategy = { shouldAllowPut: sinon.stub().returns(false) };
        const res = {
          status: sinon.stub().returnsThis(),
          send: sinon.stub(),
        };
        routes['PUT /hours'](validPutReq(), res);
        assert.ok(app.securityStrategy.shouldAllowPut.called);
        assert.ok(res.status.calledWith(403));
      });

      it('allows the write when the security strategy permits it', async function () {
        app.securityStrategy = { shouldAllowPut: sinon.stub().returns(true) };
        const res = {
          status: sinon.stub().returnsThis(),
          send: sinon.stub(),
        };
        routes['PUT /hours'](validPutReq(), res);
        await new Promise((r) => setTimeout(r, 200));
        assert.ok(res.status.calledWith(200));
      });
    });

    describe('PUT /hours payload limits', function () {
      beforeEach(async function () {
        await start(defaultOptions);
        registerRoutes();
      });

      it('rejects more than the maximum number of engines', function () {
        const paths = [];
        for (let i = 0; i < 65; i += 1) {
          paths.push({
            path: `propulsion.e${i}.revolutions`,
            runTime: 0,
            runTimeTrip: 0,
          });
        }
        const res = {
          status: sinon.stub().returnsThis(),
          send: sinon.stub(),
        };
        routes['PUT /hours']({ body: { paths } }, res);
        assert.ok(res.status.calledWith(400));
      });

      it('rejects duplicate paths', function () {
        const req = {
          body: {
            paths: [
              {
                path: 'propulsion.main.revolutions',
                runTime: 0,
                runTimeTrip: 0,
              },
              {
                path: 'propulsion.main.revolutions',
                runTime: 1,
                runTimeTrip: 0,
              },
            ],
          },
        };
        const res = {
          status: sinon.stub().returnsThis(),
          send: sinon.stub(),
        };
        routes['PUT /hours'](req, res);
        assert.ok(res.status.calledWith(400));
      });
    });
  });

  describe('minimum report interval', function () {
    const HOUR = 3600 * 1000;
    const MAIN = 'propulsion.main.revolutions';
    let clock;

    beforeEach(function () {
      // Fake only timeouts: setImmediate and fs I/O keep running for real.
      clock = sinon.useFakeTimers({
        now: baseMs,
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
    });

    afterEach(function () {
      plugin.stop();
      clock.restore();
    });

    function valueReports() {
      return app.handleMessage
        .getCalls()
        .map((c) => c.args[1].updates[0])
        .filter((u) => u.values);
    }

    function stopEngineAt(offsetSec) {
      deltaCallback(makeDelta(MAIN, 100, ts(0)));
      deltaCallback(makeDelta(MAIN, 0, ts(offsetSec)));
    }

    it('re-reports unchanged values every 12h by default', async function () {
      await start({ monitorPath: 'propulsion.*.revolutions' });
      stopEngineAt(60);
      const before = valueReports().length;
      // Repeated "stopped" deltas don't change anything -> no report.
      deltaCallback(makeDelta(MAIN, 0, ts(120)));
      assert.equal(valueReports().length, before);

      clock.tick(12 * HOUR - 1);
      assert.equal(valueReports().length, before);
      clock.tick(1);
      assert.equal(valueReports().length, before + 1);
      const last = valueReports()[before];
      assert.equal(last.values[0].value, 60);
      // Periodic reports are stamped now, not with the last-running time.
      assert.equal(last.timestamp, new Date().toISOString());

      clock.tick(12 * HOUR);
      assert.equal(valueReports().length, before + 2);
    });

    it('resets the timer whenever values are reported on change', async function () {
      await start({ ...defaultOptions, minReportInterval: 1 });
      stopEngineAt(60);
      const before = valueReports().length;
      clock.tick(HOUR / 2);
      deltaCallback(makeDelta(MAIN, 100, ts(120))); // state change -> report
      assert.equal(valueReports().length, before + 1);
      clock.tick(HOUR / 2);
      assert.equal(valueReports().length, before + 1);
      clock.tick(HOUR / 2);
      assert.equal(valueReports().length, before + 2);
    });

    it('honours a custom interval and 0 disables it', async function () {
      await start({ ...defaultOptions, minReportInterval: 0 });
      stopEngineAt(60);
      const before = valueReports().length;
      clock.tick(30 * 24 * HOUR);
      assert.equal(valueReports().length, before);
    });

    it('falls back to the default for invalid values', async function () {
      await start({ ...defaultOptions, minReportInterval: -5 });
      stopEngineAt(60);
      const before = valueReports().length;
      clock.tick(12 * HOUR);
      assert.equal(valueReports().length, before + 1);
    });

    it('caps very large intervals so the timer cannot overflow', async function () {
      await start({ ...defaultOptions, minReportInterval: 1e9 });
      stopEngineAt(60);
      const before = valueReports().length;
      clock.tick(1000);
      assert.equal(valueReports().length, before);
      clock.tick(7 * 24 * HOUR);
      assert.equal(valueReports().length, before + 1);
    });

    it('stops periodic reports after plugin.stop', async function () {
      await start(defaultOptions);
      stopEngineAt(60);
      plugin.stop();
      const before = app.handleMessage.callCount;
      clock.tick(24 * HOUR);
      assert.equal(app.handleMessage.callCount, before);
    });

    it('publishes PUT edits immediately and drops removed engines', async function () {
      const routes = {};
      plugin.registerWithRouter(fakeRouter(routes));
      await start({ ...defaultOptions, minReportInterval: 1 });
      stopEngineAt(60);
      deltaCallback(makeDelta('propulsion.port.revolutions', 0, ts(60)));
      let answered;
      const answer = new Promise((resolve) => {
        answered = resolve;
      });
      const res = { status: sinon.stub().returnsThis(), send: answered };
      clock.tick(HOUR / 2);
      const staleTime = ts(0);
      routes['PUT /hours'](
        {
          body: {
            paths: [
              { path: MAIN, runTime: 7200, runTimeTrip: 0, time: staleTime },
            ],
          },
        },
        res,
      );
      assert.equal(await answer, 'OK');
      const after = valueReports();
      const putReport = after[after.length - 1];
      assert.equal(putReport.values[0].path, 'propulsion.main.runTime');
      assert.equal(putReport.values[0].value, 7200);
      // Published with the current time, not the (stale) time from the body,
      // while the stored time used for accrual is kept as sent.
      assert.equal(putReport.timestamp, new Date().toISOString());
      const getRes = { json: sinon.stub() };
      await routes['GET /hours']({}, getRes);
      assert.equal(getRes.json.getCall(0).args[0].paths[0].time, staleTime);

      const before = after.length;
      clock.tick(HOUR);
      const periodic = valueReports().slice(before);
      assert.equal(periodic.length, 1);
      assert.equal(periodic[0].values[0].path, 'propulsion.main.runTime');
    });
  });

  describe('engine API', function () {
    const MAIN = 'propulsion.main.revolutions';
    let routes;

    beforeEach(async function () {
      routes = {};
      plugin.registerWithRouter(fakeRouter(routes));
      await start(defaultOptions);
    });

    // Calls a route and resolves with { status, body } once it has answered.
    async function listed() {
      const { engines } = await new Promise((json) => {
        routes['GET /engines']({}, { json });
      });
      return JSON.parse(JSON.stringify(engines));
    }

    async function call(
      route,
      { path: enginePath, service, body, query } = {},
    ) {
      let sent = query || {};
      // Edits name the revision shown, which these tests mostly don't care about.
      if (!query && !/^GET|\/(reset|undo|done)$/.test(route)) {
        const shown = (await listed()).find((e) => e.path === enginePath);
        if (shown) sent = { revision: shown.revision };
        if (shown && body && 'runTimeTrip' in body) body.tripId = shown.tripId;
        if (shown && service && body && body.done) {
          body.doneId = shown.services.find((e) => e.id === service)?.doneId;
        }
      }
      return new Promise((resolve) => {
        let status = 200;
        const res = {
          status(code) {
            status = code;
            return res;
          },
          json(payload) {
            resolve({ status, body: JSON.parse(JSON.stringify(payload)) });
          },
        };
        routes[route](
          { params: { path: enginePath, service }, query: sent, body },
          res,
        );
      });
    }

    function run(enginePath, seconds) {
      deltaCallback(makeDelta(enginePath, 100, ts(0)));
      deltaCallback(makeDelta(enginePath, 100, ts(seconds)));
    }

    it('lists engines with their live state', async function () {
      app.getSelfPath.withArgs('environment.mode.value').returns('night');
      run(MAIN, 60);
      const { body } = await call('GET /engines');
      assert.equal(body.mode, 'night');
      assert.equal(body.today, dayOf(new Date()));
      assert.equal(body.updateRate, 60);
      assert.deepEqual(body.engines, [
        {
          path: MAIN,
          id: 'main',
          name: null,
          runTime: 60,
          runTimeTrip: 60,
          tripId: body.engines[0].tripId,
          lastTrip: null,
          revision: body.engines[0].revision,
          publishes: true,
          running: true,
          lastRun: ts(60),
          removedService: null,
          services: [],
        },
      ]);
    });

    it('reports an engine as stopped once its data goes silent', async function () {
      const clock = sinon.useFakeTimers({ now: baseMs, toFake: ['Date'] });
      try {
        run(MAIN, 60);
        clock.tick(180 * 1000);
        assert.equal((await listed())[0].running, true);
        clock.tick(1);
        assert.equal((await listed())[0].running, false);
      } finally {
        clock.restore();
      }
    });

    describe('trip reset and undo', function () {
      const tripId = async () => (await listed())[0].tripId;
      const trip = async () => (await listed())[0].runTimeTrip;
      const send = (action) => (id) =>
        call(`POST /engines/:path/trip/${action}`, {
          path: MAIN,
          body: { tripId: id },
        });
      const reset = send('reset');
      const undo = send('undo');

      it('resets the trip without touching the total', async function () {
        run(MAIN, 60);
        const { status, body } = await reset(await tripId());
        assert.equal(status, 200);
        assert.equal(body.engine.runTimeTrip, 0);
        assert.equal(body.engine.runTime, 60);
        const { values } = app.handleMessage.lastCall.args[1].updates[0];
        assert.deepEqual(
          values.map((v) => v.value),
          [60, 0],
        );
      });

      it('keeps time counted since, even if that is more than before', async function () {
        run(MAIN, 10);
        const id = await tripId();
        await reset(id);
        deltaCallback(makeDelta(MAIN, 100, ts(30)));
        assert.equal(await trip(), 20);
        const { body } = await undo(id);
        assert.equal(body.undone, true);
        assert.equal(body.engine.runTimeTrip, 30);
      });

      it('keeps the same trip while the engine runs', async function () {
        run(MAIN, 60);
        const id = await tripId();
        deltaCallback(makeDelta(MAIN, 100, ts(120)));
        assert.equal(await tripId(), id);
      });

      it('changes nothing when the same request arrives twice', async function () {
        run(MAIN, 60);
        const id = await tripId();
        await reset(id);
        deltaCallback(makeDelta(MAIN, 100, ts(90)));
        assert.equal((await reset(id)).status, 200);
        assert.equal(await trip(), 30);
        await undo(id);
        assert.equal((await undo(id)).body.undone, false);
        assert.equal(await trip(), 90);
      });

      it('leaves the current trip and its undo alone if it was not reset', async function () {
        run(MAIN, 60);
        const first = await tripId();
        await reset(first);
        const second = await tripId();
        assert.equal((await undo(second)).body.undone, false);
        assert.equal(await tripId(), second);
        assert.equal((await undo(first)).body.undone, true);
        assert.equal(await trip(), 60);
      });

      it('refuses to edit a trip that was reset meanwhile', async function () {
        run(MAIN, 60);
        const [{ tripId: id, revision }] = await listed();
        await reset(id);
        const edit = (body) =>
          call('PATCH /engines/:path', {
            path: MAIN,
            query: { revision },
            body,
          });
        assert.equal((await edit({ runTimeTrip: 5, tripId: id })).status, 409);
        assert.equal((await edit({ runTimeTrip: 5 })).status, 409);
        assert.equal((await undo(id)).body.undone, true);
        assert.equal((await edit({ name: 'A' })).status, 200);
      });

      it('refuses a reset that arrives after its undo', async function () {
        run(MAIN, 60);
        const id = await tripId();
        await reset(id);
        await undo(id);
        assert.equal((await reset(id)).status, 409);
        assert.equal(await trip(), 60);
      });

      const put = (body) =>
        new Promise((resolve) => {
          const res = { status: () => res, send: resolve };
          routes['PUT /hours']({ body }, res);
        });
      Object.entries({
        'another reset': async () => reset(await tripId()),
        'an edit': () =>
          call('PATCH /engines/:path', {
            path: MAIN,
            body: { runTimeTrip: 7 },
          }),
        'PUT /hours': () =>
          put({ paths: [{ path: MAIN, runTime: 60, runTimeTrip: 7 }] }),
        'removing the engine': async () => {
          await call('DELETE /engines/:path', { path: MAIN });
          run(MAIN, 30);
        },
      }).forEach(([name, change]) => {
        it(`leaves the new trip alone after ${name}`, async function () {
          run(MAIN, 60);
          const first = await tripId();
          await reset(first);
          const second = await tripId();
          await change();
          const before = await trip();
          assert.equal((await undo(first)).body.undone, false);
          assert.equal((await reset(first)).status, 409);
          if (name !== 'another reset') {
            assert.equal((await reset(second)).status, 409);
          }
          assert.equal(await trip(), before);
        });
      });

      it('is saved and answered even if publishing fails, which is retried', async function () {
        run(MAIN, 60);
        const id = await tripId();
        app.setPluginStatus = sinon.stub().throws(new Error('busy'));
        const clock = sinon.useFakeTimers({
          now: baseMs,
          toFake: ['setTimeout', 'clearTimeout'],
        });
        try {
          app.handleMessage.throws(new Error('busy'));
          assert.equal((await reset(id)).status, 200);
          assert.equal(await trip(), 0);
          app.handleMessage.resetBehavior();
          app.handleMessage.resetHistory();
          clock.tick(60 * 1000);
          const { values } = app.handleMessage.lastCall.args[1].updates[0];
          assert.equal(values[1].value, 0);
        } finally {
          clock.restore();
        }
      });

      it('sets hours as they are sent with PUT /hours, again and again', async function () {
        run(MAIN, 100);
        const list = { paths: [{ path: MAIN, runTime: 5000, runTimeTrip: 7 }] };
        const counters = async () => {
          const [{ runTime, runTimeTrip }] = await listed();
          return [runTime, runTimeTrip];
        };
        assert.equal(await put(list), 'OK');
        assert.deepEqual(await counters(), [5000, 7]);
        deltaCallback(makeDelta(MAIN, 100, ts(150)));
        assert.deepEqual(await counters(), [5050, 57]);
        assert.equal(await put(list), 'OK');
        assert.deepEqual(await counters(), [5000, 7]);
      });

      it('keeps the undo when PUT /hours leaves the trip as it is', async function () {
        run(MAIN, 60);
        const id = await tripId();
        await reset(id);
        const next = await tripId();
        await put({ paths: [{ path: MAIN, runTime: 90, runTimeTrip: 0 }] });
        assert.equal(await tripId(), next);
        assert.equal((await undo(id)).body.undone, true);
        assert.equal(await trip(), 60);
      });

      it('lists the trip that was reset for a day, and undoes it no longer than that', async function () {
        const clock = sinon.useFakeTimers({ now: baseMs, toFake: ['Date'] });
        try {
          run(MAIN, 60);
          const id = await tripId();
          await reset(id);
          const last = async () => (await listed())[0].lastTrip;
          assert.deepEqual(await last(), { id, runTime: 60 });
          clock.tick(24 * 3600 * 1000);
          assert.equal(await last(), null);
          assert.equal((await undo(id)).body.undone, false);
          assert.equal(await trip(), 0);
          clock.setSystemTime(baseMs + 24 * 3600 * 1000 - 1);
          assert.equal((await undo(id)).body.undone, true);
          assert.equal(await trip(), 60);
          assert.equal(await last(), null);
        } finally {
          clock.restore();
        }
      });

      it('still works after a rename and a restart', async function () {
        run(MAIN, 60);
        const id = await tripId();
        await reset(id);
        await call('PATCH /engines/:path', { path: MAIN, body: { name: 'A' } });
        const next = await tripId();
        await plugin.stop();
        await start(defaultOptions);
        assert.equal(await trip(), 0);
        assert.equal(await tripId(), next);
        assert.equal((await undo(id)).body.undone, true);
        assert.equal(await trip(), 60);
      });

      it('refuses requests that name no trip', async function () {
        run(MAIN, 60);
        const results = await Promise.all(
          [undefined, null, '', 5].flatMap((id) => [reset(id), undo(id)]),
        );
        results.forEach(({ status }) => assert.equal(status, 400));
        assert.equal(await trip(), 60);
      });

      it('never makes a trip too long to store', async function () {
        run(MAIN, 60);
        const edit = () =>
          call('PATCH /engines/:path', {
            path: MAIN,
            body: { runTimeTrip: 1.7e308 },
          });
        await edit();
        const id = await tripId();
        await reset(id);
        // Not through an edit, which would start another trip.
        await plugin.stop();
        const file = path.join(tmpDir, 'engines.json');
        const data = JSON.parse(await fs.readFile(file));
        data.engines.paths[0].runTimeTrip = 1.7e308;
        await fs.writeFile(file, JSON.stringify(data));
        await start(defaultOptions);
        assert.equal((await undo(id)).body.undone, false);
        assert.equal(await trip(), 1.7e308);
      });
    });

    it('takes a change back when it cannot be saved', async function () {
      run(MAIN, 60);
      await call('PATCH /engines/:path', { path: MAIN, body: { name: 'A' } });
      const before = await listed();
      await fs.rm(tmpDir, { recursive: true });
      const published = () =>
        app.handleMessage.lastCall.args[1].updates[0].values.map(
          (v) => v.value,
        );

      const attempts = [
        ['PATCH /engines/:path', { runTimeTrip: 0 }],
        ['PATCH /engines/:path', { name: 'B', runTime: 5 }],
        ['POST /engines/:path/services', { name: 'Oil', everyHours: 1 }],
        ['DELETE /engines/:path', undefined],
      ];
      for (let i = 0; i < attempts.length; i += 1) {
        const [route, body] = attempts[i];
        // eslint-disable-next-line no-await-in-loop
        const { status } = await call(route, { path: MAIN, body });
        assert.equal(status, 500);
        assert.deepEqual(published(), [60, 60]);
      }
      assert.deepEqual(await listed(), before);
      await fs.mkdir(tmpDir);
    });

    describe('while a save is slow and then fails', function () {
      const wait = setTimeout;
      let write;
      let clock;
      let fail;

      // Loads a copy of the plugin whose file writes the test controls, and
      // holds its first save until fail() is called.
      beforeEach(async function () {
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        write = sinon.stub(fs, 'writeFile').callThrough();
        write.onFirstCall().returns(
          new Promise((resolve, reject) => {
            fail = () => reject(new Error('disk full'));
          }),
        );
        delete require.cache[require.resolve('../index')];
        // eslint-disable-next-line global-require
        plugin = require('../index')(app);
        routes = {};
        plugin.registerWithRouter(fakeRouter(routes));
        await start(defaultOptions);
        run(MAIN, 60);
      });

      afterEach(function () {
        clock.restore();
        write.restore();
        delete require.cache[require.resolve('../index')];
      });

      const settle = () =>
        new Promise((r) => {
          wait(r, 50);
        });

      // Holds the next save instead, until the returned function fails it.
      function hold() {
        write.onCall(write.callCount).returns(
          new Promise((resolve, reject) => {
            fail = () => reject(new Error('disk full'));
          }),
        );
        return fail;
      }

      function legacyPut(paths) {
        return new Promise((resolve) => {
          const res = { status: () => res, send: resolve };
          routes['PUT /hours']({ body: { paths } }, res);
        });
      }

      const published = () =>
        app.handleMessage.lastCall.args[1].updates[0].values.map(
          (v) => v.value,
        );

      async function stored() {
        await settle();
        const file = await fs.readFile(path.join(tmpDir, 'engines.json'));
        const [engine] = JSON.parse(file).engines.paths;
        return [engine.runTime, engine.runTimeTrip];
      }

      it('moves reminders to a new monitored entry even while saving fails', async function () {
        write.resetBehavior();
        write.callThrough();
        const names = async () =>
          Object.fromEntries(
            (await listed()).map((e) => [e.path, e.services.map((i) => i.id)]),
          );
        const states = () =>
          app.handleMessage
            .getCalls()
            .flatMap((c) => c.args[1].updates[0].values || [])
            .filter((v) => /^notifications/.test(v.path))
            .map((v) => [v.path.split('.')[2], v.value.state]);
        const entry = (id, leaf) => `propulsion.${id}.${leaf}`;
        const add = (enginePath) =>
          call('POST /engines/:path/services', {
            path: enginePath,
            body: {
              name: 'Oil',
              everyMonths: 12,
              done: { date: '2020-01-01' },
            },
          });
        await legacyPut(
          ['a', 'b'].map((id) => ({
            path: entry(id, 'state'),
            runTime: 7200,
            runTimeTrip: 0,
          })),
        );
        await add(entry('a', 'state'));
        await add(entry('b', 'state'));

        // Both take over while a change to the first is being saved, and fails.
        const failSave = hold();
        const edit = call('PATCH /engines/:path', {
          path: entry('a', 'state'),
          body: { name: 'Port' },
        });
        await settle();
        run(entry('a', 'revolutions'), 60);
        run(entry('b', 'revolutions'), 60);
        failSave();
        assert.equal((await edit).status, 500);
        const moved = {
          [entry('a', 'state')]: [],
          [entry('b', 'state')]: [],
          [entry('a', 'revolutions')]: ['oil'],
          [entry('b', 'revolutions')]: ['oil'],
        };
        assert.deepEqual(await names(), moved);
        // No warning went away meanwhile.
        assert.deepEqual(states(), [
          ['a', 'warn'],
          ['b', 'warn'],
        ]);
        await plugin.stop();
        await start(defaultOptions);
        assert.deepEqual(await names(), moved);
      });

      it('counts what a new entry has run before a stop during a save', async function () {
        write.resetBehavior();
        write.callThrough();
        const from = 'propulsion.gen.state';
        const to = 'propulsion.gen.revolutions';
        await legacyPut([{ path: from, runTime: 7200, runTimeTrip: 0 }]);
        await call('POST /engines/:path/services', {
          path: from,
          body: { name: 'Oil', everyHours: 10 },
        });
        const failSave = hold();
        const edit = call('PATCH /engines/:path', {
          path: from,
          body: { name: 'Genset' },
        });
        await settle();
        run(to, 60);
        const stopping = plugin.stop();
        failSave();
        assert.equal((await edit).status, 500);
        await stopping;
        await start(defaultOptions);
        const engine = (await listed()).find((e) => e.path === to);
        assert.equal(engine.runTime, 60);
        assert.equal(engine.services[0].remaining, 10 * 3600 - 60);
      });

      it('can still put a reminder back if removing the next one failed', async function () {
        write.resetBehavior();
        write.callThrough();
        const send = (method, service, action = '') =>
          call(`${method} /engines/:path/services/:service${action}`, {
            path: MAIN,
            service,
          });
        const add = (name) =>
          call('POST /engines/:path/services', {
            path: MAIN,
            body: { name, everyHours: 5 },
          });
        await add('Oil');
        await add('Belt');
        assert.equal((await send('DELETE', 'oil')).status, 200);
        const failSave = hold();
        const removing = send('DELETE', 'belt');
        await settle();
        failSave();
        assert.equal((await removing).status, 500);
        const { status, body } = await send('POST', 'oil', '/restore');
        assert.equal(status, 200);
        assert.deepEqual(
          body.engine.services.map(({ id }) => id),
          ['belt', 'oil'],
        );
      });

      it('keeps counting and never shows or stores the change', async function () {
        const reset = call('PATCH /engines/:path', {
          path: MAIN,
          body: { runTimeTrip: 0 },
        });
        await settle();
        deltaCallback(makeDelta(MAIN, 100, ts(90)));
        assert.deepEqual(published(), [90, 90]);
        assert.equal((await listed())[0].runTimeTrip, 90);
        clock.tick(5000); // the report's own save now waits behind the first
        fail();
        assert.equal((await reset).status, 500);
        // The retry hasn't run (its timer is faked): this is the queued save.
        assert.deepEqual(await stored(), [90, 90]);
        assert.equal(write.callCount, 2);
      });

      it('tries a failed routine save again although nothing changes', async function () {
        write.resetBehavior();
        write.rejects(new Error('disk full'));
        deltaCallback(makeDelta(MAIN, 0, ts(90)));
        clock.tick(5000);
        await settle();
        write.resetBehavior();
        write.callThrough();
        clock.tick(5000);
        assert.deepEqual(await stored(), [90, 90]);
      });

      it('leaves an engine alone when removing it fails', async function () {
        const removal = call('DELETE /engines/:path', { path: MAIN });
        await settle();
        deltaCallback(makeDelta(MAIN, 100, ts(100)));
        fail();
        assert.equal((await removal).status, 500);
        assert.deepEqual(published(), [100, 100]);
        assert.equal((await listed())[0].runTime, 100);
      });

      it('adds what is counted while a change is being saved', async function () {
        write.resetBehavior();
        write.callThrough();
        const port = 'propulsion.port.revolutions';
        const until = {};
        const slow = () =>
          write.onCall(write.callCount).callsFake(async (...args) => {
            await new Promise((resolve) => {
              until.saved = resolve;
            });
            return write.wrappedMethod.apply(fs, args);
          });
        slow();
        const edit = call('PATCH /engines/:path', {
          path: MAIN,
          body: { runTime: 1000, runTimeTrip: 0 },
        });
        await settle();
        deltaCallback(makeDelta(MAIN, 100, ts(90)));
        assert.equal((await listed())[0].runTime, 90);
        until.saved();
        const { body } = await edit;
        assert.equal(body.engine.runTime, 1030);
        assert.equal(body.engine.runTimeTrip, 30);

        slow();
        const bulk = legacyPut([
          { path: port, runTime: 5, runTimeTrip: 5 },
          { path: MAIN, runTime: 2000, runTimeTrip: 2000 },
        ]);
        await settle();
        deltaCallback(makeDelta(port, 100, ts(100)));
        deltaCallback(makeDelta(port, 100, ts(120)));
        deltaCallback(makeDelta('propulsion.gen.revolutions', 0, ts(120)));
        deltaCallback(makeDelta(MAIN, 0, ts(100)));
        until.saved();
        assert.equal(await bulk, 'OK');
        assert.deepEqual(
          (await listed()).map((e) => [e.id, e.runTime, e.running]),
          [
            ['port', 25, true],
            ['main', 2010, false],
            ['gen', 0, false],
          ],
        );
      });

      describe('and the engine is being removed', function () {
        // Reports during the save, then one after it: what is on the new entry?
        Object.entries({
          'ran on': [[[100, 90]], [100, 150], 90, true],
          'stopped and started at once': [
            [
              [0, 60],
              [100, 60],
            ],
            [100, 150],
            90,
            true,
          ],
          stopped: [[[0, 90]], [0, 150], 30, false],
          'sent nothing': [[], [100, 150], 0, true],
        }).forEach(([name, [during, after, runTime, running]]) => {
          it(`starts again from zero if it ${name}`, async function () {
            const until = {};
            write.resetBehavior();
            write.callsFake(async (...args) => {
              await new Promise((resolve) => {
                until.saved = resolve;
              });
              return write.wrappedMethod.apply(fs, args);
            });
            const removal = call('DELETE /engines/:path', { path: MAIN });
            await settle();
            during.forEach(([value, at]) =>
              deltaCallback(makeDelta(MAIN, value, ts(at))),
            );
            until.saved();
            assert.equal((await removal).status, 200);
            assert.equal((await listed()).length, during.length ? 1 : 0);
            deltaCallback(makeDelta(MAIN, after[0], ts(after[1])));
            const [engine] = await listed();
            assert.equal(engine.runTime, runTime);
            assert.equal(engine.running, running);
            write.resetBehavior();
            write.callThrough();
          });
        });

        it('is saved as back even if the plugin stops meanwhile', async function () {
          deltaCallback(makeDelta(MAIN, 0, ts(60)));
          const until = {};
          write.resetBehavior();
          write.callsFake(async (...args) => {
            await new Promise((resolve) => {
              until.saved = resolve;
            });
            return write.wrappedMethod.apply(fs, args);
          });
          const removal = call('DELETE /engines/:path', { path: MAIN });
          await settle();
          deltaCallback(makeDelta(MAIN, 0, ts(90)));
          const stopped = plugin.stop();
          const { saved } = until;
          write.resetBehavior();
          write.callThrough();
          saved();
          await removal;
          await stopped;
          assert.deepEqual(await stored(), [0, 0]);
        });

        it('starts again from zero if it started', async function () {
          deltaCallback(makeDelta(MAIN, 0, ts(60)));
          const until = {};
          write.resetBehavior();
          write.callsFake(async (...args) => {
            await new Promise((resolve) => {
              until.saved = resolve;
            });
            return write.wrappedMethod.apply(fs, args);
          });
          const removal = call('DELETE /engines/:path', { path: MAIN });
          await settle();
          deltaCallback(makeDelta(MAIN, 100, ts(90)));
          until.saved();
          assert.equal((await removal).status, 200);
          deltaCallback(makeDelta(MAIN, 100, ts(150)));
          assert.equal((await listed())[0].runTime, 60);
          write.resetBehavior();
          write.callThrough();
        });
      });

      it('keeps the hours when the plugin stops meanwhile', async function () {
        const reset = call('PATCH /engines/:path', {
          path: MAIN,
          body: { runTimeTrip: 0 },
        });
        await settle();
        const stopped = plugin.stop();
        fail();
        assert.equal((await reset).status, 500);
        await stopped;
        assert.deepEqual(await stored(), [60, 60]);
        clock.tick(60000); // nothing may be saved after stopping
        assert.deepEqual(await stored(), [60, 60]);
      });

      it('does not mix a failed removal with another stored entry', async function () {
        write.resetBehavior();
        write.callThrough();
        const other = 'propulsion.main.state';
        await legacyPut([
          { path: MAIN, runTime: 7, runTimeTrip: 7 },
          { path: other, runTime: 500, runTimeTrip: 500 },
        ]);
        hold();
        const removal = call('DELETE /engines/:path', { path: MAIN });
        await settle();
        deltaCallback(makeDelta(MAIN, 100, ts(100)));
        deltaCallback(makeDelta(MAIN, 100, ts(160)));
        fail();
        assert.equal((await removal).status, 500);
        assert.deepEqual(
          (await listed()).map((e) => [e.path, e.runTime, e.running]),
          [
            // Running since 60 s, so 100 s more until 160 s.
            [MAIN, 107, true],
            [other, 500, false],
          ],
        );
      });

      it('ignores a failed PUT /hours, which waits its turn', async function () {
        const reset = call('PATCH /engines/:path', {
          path: MAIN,
          body: { runTimeTrip: 0 },
        });
        await settle();
        const bulk = legacyPut([{ path: MAIN, runTime: 5, runTimeTrip: 5 }]);
        await settle();
        const failFirst = fail;
        const failSecond = hold();
        failFirst();
        assert.equal((await reset).status, 500);
        await settle();
        deltaCallback(makeDelta(MAIN, 0, ts(90)));
        failSecond();
        assert.equal(await bulk, 'Failed to save data');
        const [engine] = await listed();
        assert.equal(engine.runTime, 90);
        assert.equal(engine.running, false);
      });

      it('keeps the hours when stopped twice', async function () {
        clock.tick(5000);
        await settle();
        const first = plugin.stop();
        const again = plugin.stop();
        fail();
        await Promise.all([first, again]);
        assert.deepEqual(await stored(), [60, 60]);
      });

      it('keeps what engines reported during a failed PUT /hours', async function () {
        write.resetBehavior();
        write.callThrough();
        const old = '2020-01-01T00:00:00.000Z';
        const idle = { runTime: 7, runTimeTrip: 7, running: false, time: old };
        const port = 'propulsion.port.revolutions';
        await legacyPut([{ path: MAIN, ...idle }]);
        hold();
        const bulk = legacyPut([
          { path: MAIN, ...idle, runTime: 900 },
          { path: port, ...idle },
        ]);
        await settle();
        deltaCallback(makeDelta(MAIN, 100, ts(100)));
        deltaCallback(makeDelta(port, 100, ts(100)));
        deltaCallback(makeDelta(port, 100, ts(130)));
        fail();
        await bulk;
        assert.deepEqual(
          (await listed()).map((e) => [e.path, e.runTime, e.running]),
          [
            [MAIN, 47, true],
            [port, 30, true],
          ],
        );
      });

      it('can start again while the last save is failing', async function () {
        const waiting = call('PATCH /engines/:path', {
          path: MAIN,
          body: { runTimeTrip: 0 },
        });
        await settle();
        const late = call('PATCH /engines/:path', {
          path: MAIN,
          body: { runTime: 5 },
        });
        await settle();
        const ended = plugin.stop();
        plugin.start(defaultOptions);
        fail();
        await ended;
        assert.equal((await waiting).status, 500);
        assert.equal((await late).status, 503);
        assert.deepEqual(
          (await listed()).map((e) => [e.runTime, e.runTimeTrip]),
          [[60, 60]],
        );
      });

      it('makes the next change wait, so undoing cannot distort it', async function () {
        const reset = call('PATCH /engines/:path', {
          path: MAIN,
          body: { runTimeTrip: 0 },
        });
        const edit = call('PATCH /engines/:path', {
          path: MAIN,
          body: { runTimeTrip: 500 },
        });
        await settle();
        fail();
        assert.equal((await reset).status, 500);
        assert.equal((await edit).body.engine.runTimeTrip, 500);
        assert.deepEqual(await stored(), [60, 500]);
      });
    });

    it('applies the server access rules to every change', async function () {
      run(MAIN, 60);
      app.securityStrategy = { shouldAllowPut: sinon.stub().returns(false) };
      const results = await Promise.all([
        call('POST /engines/:path/trip/reset', {
          path: MAIN,
          body: { tripId: 'x' },
        }),
        call('PATCH /engines/:path', { path: MAIN, body: { name: 'A' } }),
        call('DELETE /engines/:path', { path: MAIN }),
      ]);
      assert.deepEqual(
        results.map(({ status }) => status),
        [403, 403, 403],
      );
      const [engine] = await listed();
      assert.equal(engine.runTimeTrip, 60);
      assert.equal(engine.name, null);
    });

    it('changes only the fields sent, keeping hours accrued meanwhile', async function () {
      run(MAIN, 60);
      deltaCallback(makeDelta(MAIN, 100, ts(120)));
      const { body } = await call('PATCH /engines/:path', {
        path: MAIN,
        body: { name: '  Main\nengine ' },
      });
      assert.equal(body.engine.name, 'Main engine');
      assert.equal(body.engine.runTime, 120);

      await call('PATCH /engines/:path', {
        path: MAIN,
        body: { runTime: 3600 },
      });
      const [engine] = await listed();
      assert.equal(engine.runTime, 3600);
      assert.equal(engine.runTimeTrip, 120);
      assert.equal(engine.name, 'Main engine');
    });

    it('rejects invalid changes and unknown engines', async function () {
      run(MAIN, 60);
      const invalid = [
        {},
        undefined,
        { runTime: -1 },
        { runTime: '5' },
        { runTimeTrip: null },
        { name: 5 },
      ];
      const results = await Promise.all(
        invalid.map((body) =>
          call('PATCH /engines/:path', { path: MAIN, body }),
        ),
      );
      results.forEach(({ status }) => assert.equal(status, 400));
      const missing = await call('DELETE /engines/:path', { path: 'nope' });
      assert.equal(missing.status, 404);
      assert.equal((await listed())[0].runTime, 60);
    });

    it('refuses to edit or remove an engine that has changed since', async function () {
      run(MAIN, 60);
      const { revision } = (await listed())[0];
      const edit = (sent, body = { name: 'B' }) =>
        call('PATCH /engines/:path', { path: MAIN, query: sent, body });
      const remove = (sent) =>
        call('DELETE /engines/:path', { path: MAIN, query: sent });
      assert.equal((await edit({})).status, 400);
      assert.equal((await remove({})).status, 400);

      // Counting and trip resets are no edits.
      deltaCallback(makeDelta(MAIN, 100, ts(90)));
      const { tripId } = (await listed())[0];
      await call('POST /engines/:path/trip/reset', {
        path: MAIN,
        body: { tripId },
      });
      assert.equal((await edit({ revision }, { name: 'A' })).status, 200);
      assert.equal((await edit({ revision })).status, 409);
      assert.equal((await remove({ revision })).status, 409);

      const latest = (await listed())[0];
      await call('DELETE /engines/:path', { path: MAIN });
      run(MAIN, 30);
      const old = { revision: latest.revision };
      assert.equal((await edit(old)).status, 409);
      assert.equal((await remove(old)).status, 409);
      const [engine] = await listed();
      assert.equal(engine.name, null);
      assert.equal(engine.runTime, 30);
    });

    it('removes one engine and leaves the others', async function () {
      run(MAIN, 60);
      run('propulsion.port.revolutions', 60);
      await call('DELETE /engines/:path', { path: MAIN });
      const left = await listed();
      assert.deepEqual(
        left.map((e) => e.id),
        ['port'],
      );
    });

    it('keeps names through a restart and a legacy PUT /hours', async function () {
      run(MAIN, 60);
      await call('PATCH /engines/:path', {
        path: MAIN,
        body: { name: 'Volvo' },
      });
      await new Promise((resolve) => {
        const res = { status: () => res, send: resolve };
        routes['PUT /hours'](
          { body: { paths: [{ path: MAIN, runTime: 10, runTimeTrip: 0 }] } },
          res,
        );
      });
      assert.equal((await listed())[0].name, 'Volvo');
      await plugin.stop();
      await start(defaultOptions);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal((await listed())[0].name, 'Volvo');
    });

    describe('service reminders', function () {
      const SERVICES = '/engines/:path/services';
      const PATH = 'notifications.propulsion.main.service.oil-and-filter';

      function notifications() {
        return app.handleMessage
          .getCalls()
          .flatMap((c) => c.args[1].updates[0].values || [])
          .filter((v) => v.path === PATH)
          .map((v) => v.value.state);
      }

      async function addOil(extra) {
        const { body } = await call(`POST ${SERVICES}`, {
          path: MAIN,
          body: { name: 'Oil and filter', everyHours: 1, ...extra },
        });
        return body.engine.services[0];
      }

      const currentDoneId = async () => (await listed())[0].services[0].doneId;
      const send = (action) => (doneId) =>
        call(`POST ${SERVICES}/:service/${action}`, {
          path: MAIN,
          service: 'oil-and-filter',
          body: { doneId },
        });
      const finish = send('done');
      const undoFinish = send('undo');

      it('notifies as the job comes due and clears when it is done', async function () {
        run(MAIN, 60);
        const added = await addOil();
        assert.equal(added.id, 'oil-and-filter');
        assert.equal(added.remaining, 3600);
        assert.deepEqual(notifications(), ['normal']);

        for (let at = 120; at <= 60 + 3600; at += 60) {
          deltaCallback(makeDelta(MAIN, 100, ts(at)));
        }
        assert.deepEqual(notifications(), ['normal', 'alert', 'warn']);
        assert.equal((await listed())[0].services[0].state, 'due');

        const doneId = await currentDoneId();
        const { body } = await finish(doneId);
        assert.equal(body.engine.services[0].state, 'ok');
        assert.deepEqual(notifications(), [
          'normal',
          'alert',
          'warn',
          'normal',
        ]);

        assert.equal((await undoFinish(doneId)).body.undone, true);
        assert.equal((await listed())[0].services[0].state, 'due');
      });

      it('sends a notification again that the server did not take', async function () {
        run(MAIN, 60);
        const clock = sinon.useFakeTimers({
          now: baseMs,
          toFake: ['setTimeout', 'clearTimeout'],
        });
        try {
          app.handleMessage.throws(new Error('busy'));
          await addOil({ done: { date: '2020-01-01' }, everyMonths: 12 });
          app.handleMessage.resetBehavior();
          app.handleMessage.resetHistory();
          clock.tick(60 * 1000);
          assert.deepEqual(notifications(), ['warn']);
        } finally {
          clock.restore();
        }
      });

      it('clears the notification when the reminder or engine goes', async function () {
        run(MAIN, 60);
        await addOil({ done: { date: '2020-01-01' }, everyMonths: 12 });
        await call(`DELETE ${SERVICES}/:service`, {
          path: MAIN,
          service: 'oil-and-filter',
        });
        assert.deepEqual(notifications(), ['warn', 'normal']);
        assert.deepEqual((await listed())[0].services, []);

        await addOil({ done: { date: '2020-01-01' }, everyMonths: 12 });
        await call('DELETE /engines/:path', { path: MAIN });
        assert.deepEqual(notifications(), ['warn', 'normal', 'warn', 'normal']);
      });

      it('keeps notifications right across a restart', async function () {
        const overdue = { done: { date: '2020-01-01' }, everyMonths: 12 };
        run(MAIN, 60);
        await addOil(overdue);
        plugin.stop();
        await start({});
        assert.deepEqual(notifications(), ['warn', 'warn']);

        // Done just as the plugin restarts: the old warning must not stay.
        const finishing = finish(await currentDoneId());
        await new Promise(setImmediate);
        plugin.stop();
        await finishing;
        await start({});
        assert.equal((await listed())[0].services[0].state, 'ok');
        assert.deepEqual(notifications(), ['warn', 'warn', 'normal']);
      });

      it('corrects what the server may still show from before', async function () {
        run(MAIN, 60);
        const body = { name: 'Belt', everyHours: 5 };
        await call(`POST ${SERVICES}`, { path: MAIN, body });
        await addOil();
        await call(`DELETE ${SERVICES}/:service`, {
          path: MAIN,
          service: 'oil-and-filter',
        });
        await plugin.stop();
        // A new plugin object knows nothing of what was sent.
        plugin = createPlugin(app);
        app.handleMessage.resetHistory();
        await start(defaultOptions);
        const sent = app.handleMessage
          .getCalls()
          .flatMap((c) => c.args[1].updates[0].values || [])
          .filter((v) => /^notifications/.test(v.path))
          .map((v) => [v.path.split('.').pop(), v.value.state]);
        assert.deepEqual(sent, [
          ['belt', 'normal'],
          ['oil-and-filter', 'normal'],
        ]);
      });

      it('updates the notification when the engine is renamed', async function () {
        const texts = () =>
          app.handleMessage
            .getCalls()
            .flatMap((c) => c.args[1].updates[0].values || [])
            .filter((v) => v.path === PATH)
            .map((v) => v.value.message);
        run(MAIN, 60);
        await addOil({ done: { date: '2020-01-01' }, everyMonths: 12 });
        await call('PATCH /engines/:path', {
          path: MAIN,
          body: { name: 'Volvo' },
        });
        assert.deepEqual(texts(), [
          'Oil and filter is due (Main)',
          'Oil and filter is due (Volvo)',
        ]);
      });

      it('refuses hours above the total, and unreadable values', async function () {
        run(MAIN, 60);
        const bad = [{ runTime: 7200 }, 'yesterday', { date: '+275760-09-13' }];
        const answers = await Promise.all(
          bad.map((done) =>
            call(`POST ${SERVICES}`, {
              path: MAIN,
              body: { name: 'Oil', everyMonths: 12, done },
            }),
          ),
        );
        assert.deepEqual(
          answers.map(({ status }) => status),
          [400, 400, 400],
        );
        assert.deepEqual((await listed())[0].services, []);
      });

      it('is unaffected by correcting the total', async function () {
        run(MAIN, 60);
        await addOil();
        await call('PATCH /engines/:path', {
          path: MAIN,
          body: { runTime: 4200 * 3600 },
        });
        assert.equal((await listed())[0].services[0].remaining, 3600);
        await new Promise((resolve) => {
          const res = { status: () => res, send: resolve };
          routes['PUT /hours'](
            { body: { paths: [{ path: MAIN, runTime: 5, runTimeTrip: 0 }] } },
            res,
          );
        });
        assert.equal((await listed())[0].services[0].remaining, 3600);
      });

      it('can undo after the total was corrected far down', async function () {
        run(MAIN, 60);
        const patch = (runTime) =>
          call('PATCH /engines/:path', { path: MAIN, body: { runTime } });
        await patch(4200 * 3600);
        await addOil();
        run(MAIN, 60);
        await patch(10);
        const before = (await listed())[0].services[0].remaining;
        const doneId = await currentDoneId();
        await finish(doneId);
        // A correction in between moves the earlier interval as well.
        await patch(20);
        await undoFinish(doneId);
        assert.equal((await listed())[0].services[0].remaining, before);
      });

      it('marks a job done once, however often the request arrives', async function () {
        run(MAIN, 60);
        await addOil();
        const first = await currentDoneId();
        deltaCallback(makeDelta(MAIN, 100, ts(120)));
        await finish(first);
        deltaCallback(makeDelta(MAIN, 100, ts(180)));
        assert.equal((await finish(first)).status, 200);
        assert.equal((await listed())[0].services[0].doneRunTime, 120);

        await plugin.stop();
        await start(defaultOptions);
        assert.equal((await undoFinish(first)).body.undone, true);
        assert.equal((await listed())[0].services[0].doneRunTime, 60);
        assert.equal((await undoFinish(first)).body.undone, false);
        assert.equal((await finish(first)).status, 409);

        // Not done yet: nothing to undo, and it can still be marked done.
        const second = await currentDoneId();
        assert.equal((await undoFinish(second)).body.undone, false);
        assert.equal(await currentDoneId(), second);
        assert.equal((await finish(undefined)).status, 400);
      });

      it('lists the finished interval for a day, and undoes it no longer than that', async function () {
        const clock = sinon.useFakeTimers({ now: baseMs, toFake: ['Date'] });
        try {
          run(MAIN, 60);
          await addOil();
          const last = async () => (await listed())[0].services[0].lastDone;
          assert.equal(await last(), null);
          const doneId = await currentDoneId();
          await finish(doneId);
          assert.equal((await last()).id, doneId);
          clock.tick(24 * 3600 * 1000);
          assert.equal(await last(), null);
          assert.equal((await undoFinish(doneId)).body.undone, false);
          clock.setSystemTime(baseMs + 24 * 3600 * 1000 - 1);
          assert.equal((await undoFinish(doneId)).body.undone, true);
        } finally {
          clock.restore();
        }
      });

      it('refuses to change reminders of an engine edited since', async function () {
        run(MAIN, 60);
        const query = { revision: (await listed())[0].revision };
        await addOil();
        const before = (await listed())[0].services;
        const body = { name: 'Oil', everyHours: 5 };
        const service = 'oil-and-filter';
        const results = await Promise.all([
          call(`POST ${SERVICES}`, { path: MAIN, query, body }),
          call(`PUT ${SERVICES}/:service`, {
            path: MAIN,
            service,
            query,
            body,
          }),
          call(`DELETE ${SERVICES}/:service`, { path: MAIN, service, query }),
        ]);
        results.forEach(({ status }) => assert.equal(status, 409));
        assert.deepEqual((await listed())[0].services, before);
      });

      it('leaves an edited interval alone', async function () {
        run(MAIN, 60);
        await addOil();
        const first = await currentDoneId();
        await finish(first);
        const edit = (extra) =>
          call(`PUT ${SERVICES}/:service`, {
            path: MAIN,
            service: 'oil-and-filter',
            body: { name: 'Oil', everyHours: 2, ...extra },
          });
        const second = await currentDoneId();
        await edit({});
        assert.equal(await currentDoneId(), second);
        await edit({ done: { runTime: 30 } });
        assert.equal((await undoFinish(first)).body.undone, false);
        assert.equal((await finish(second)).status, 409);
        assert.equal((await listed())[0].services[0].doneRunTime, 30);
      });

      it('refuses to correct an interval that has ended meanwhile', async function () {
        run(MAIN, 60);
        await addOil();
        const [{ revision, services }] = await listed();
        await finish(services[0].doneId);
        const edit = (extra) =>
          call(`PUT ${SERVICES}/:service`, {
            path: MAIN,
            service: 'oil-and-filter',
            query: { revision },
            body: { name: 'Oil', everyHours: 2, ...extra },
          });
        const { doneId } = services[0];
        const done = { runTime: 30 };
        assert.equal((await edit({ done, doneId })).status, 409);
        assert.equal((await edit({ done })).status, 409);
        assert.equal((await edit({})).status, 200);
      });

      it('puts a removed reminder back as it was', async function () {
        run(MAIN, 60);
        await addOil({ everyMonths: 12 });
        const doneId = await currentDoneId();
        await finish(doneId);
        const service = 'oil-and-filter';
        const request = (route) => (query) =>
          call(route, { path: MAIN, service, query });
        const remove = request(`DELETE ${SERVICES}/:service`);
        const restore = request(`POST ${SERVICES}/:service/restore`);
        const { services } = (await listed())[0];
        assert.equal((await restore()).status, 404);

        const { removalId, engine } = (await remove()).body;
        const { revision, removedService } = engine;
        assert.deepEqual(removedService, {
          id: service,
          name: 'Oil and filter',
          removalId,
        });
        await plugin.stop();
        await start(defaultOptions);
        assert.deepEqual((await listed())[0].removedService, removedService);
        assert.equal((await restore({ revision })).status, 200);
        assert.deepEqual((await listed())[0].services, services);
        assert.equal((await listed())[0].removedService, null);
        assert.equal((await restore({ revision })).status, 409); // outdated
        assert.equal((await restore()).status, 404); // done already
        assert.notEqual((await remove()).body.removalId, removalId);
        await restore();
        assert.equal((await undoFinish(doneId)).body.undone, true);
      });

      it('puts nothing back once the engine was edited', async function () {
        run(MAIN, 60);
        await addOil();
        const service = 'oil-and-filter';
        await call(`DELETE ${SERVICES}/:service`, { path: MAIN, service });
        await call('PATCH /engines/:path', {
          path: MAIN,
          body: { runTime: 7200 },
        });
        const { status } = await call(`POST ${SERVICES}/:service/restore`, {
          path: MAIN,
          service,
        });
        assert.equal(status, 404);
        assert.equal((await listed())[0].removedService, null);
        assert.deepEqual((await listed())[0].services, []);
      });

      it('puts a removed reminder back for a day', async function () {
        const clock = sinon.useFakeTimers({ now: baseMs, toFake: ['Date'] });
        try {
          run(MAIN, 60);
          await addOil();
          const service = 'oil-and-filter';
          await call(`DELETE ${SERVICES}/:service`, { path: MAIN, service });
          clock.tick(24 * 3600 * 1000);
          assert.equal((await listed())[0].removedService, null);
          clock.setSystemTime(baseMs + 24 * 3600 * 1000 - 1);
          assert.equal((await listed())[0].removedService.id, service);
        } finally {
          clock.restore();
        }
      });

      it('edits a reminder and survives a restart', async function () {
        run(MAIN, 60);
        await addOil();
        await call(`PUT ${SERVICES}/:service`, {
          path: MAIN,
          service: 'oil-and-filter',
          body: {
            name: 'Oil',
            everyHours: null,
            everyMonths: 6,
            done: { runTime: 30, date: '2026-01-05' },
          },
        });
        await plugin.stop();
        await start(defaultOptions);
        await new Promise((r) => setTimeout(r, 100));
        const [service] = (await listed())[0].services;
        assert.equal(service.id, 'oil-and-filter');
        assert.equal(service.name, 'Oil');
        assert.equal(service.everyHours, null);
        assert.equal(service.everyMonths, 6);
        assert.equal(service.doneRunTime, 30);
        assert.equal(service.dueOn, '2026-07-05');
      });

      describe('and PUT /hours, which knows nothing of them', function () {
        const OTHER = 'propulsion.main.state';
        // Resolves to the status and the text of the answer.
        const put = (paths) =>
          new Promise((resolve) => {
            const status = (code) => ({
              send: (text) => resolve([code, text]),
            });
            routes['PUT /hours']({ body: { paths } }, { status });
          });
        const restart = async () => {
          await plugin.stop();
          await start({ monitorPath: 'propulsion.*.state' });
        };

        it('stay with an engine that is left out', async function () {
          run(MAIN, 60);
          run('propulsion.gen.revolutions', 60);
          await addOil();
          const [{ services }] = (await listed()).filter(
            (e) => e.path === MAIN,
          );
          await put([{ path: OTHER, runTime: 7200, runTimeTrip: 0 }]);
          await plugin.stop();
          await start({});
          assert.deepEqual(
            (await listed()).map((e) => [e.path, e.runTime, e.services]),
            [
              [OTHER, 7200, []],
              [MAIN, 60, services],
            ],
          );
        });

        it('stay when a list from before a new detection setting is sent', async function () {
          run(MAIN, 60);
          await addOil();
          const [{ services }] = await listed();
          await restart();
          await put([{ path: MAIN, runTime: 7200, runTimeTrip: 0 }]);
          await put([{ path: MAIN, runTime: 7200, runTimeTrip: 0 }]);
          assert.deepEqual(
            (await listed()).map((e) => [e.path, e.services, e.publishes]),
            [
              [MAIN, [], false],
              [OTHER, services, true],
            ],
          );
        });

        it('follow the engine to the entry of a new detection setting', async function () {
          run(MAIN, 60);
          await addOil({ done: { date: '2020-01-01' }, everyMonths: 12 });
          const [{ services }] = await listed();
          const hours = (path, runTime) => ({ path, runTime, runTimeTrip: 0 });
          await put([hours(MAIN, 60), hours(OTHER, 7200)]);
          assert.deepEqual(notifications(), ['warn']);
          const before = (await listed()).map((e) => e.revision);
          await restart();
          const [from, to] = await listed();
          assert.deepEqual(from.services, []);
          assert.ok(
            ![from.revision, to.revision].some((r) => before.includes(r)),
          );
          assert.equal(to.services[0].doneId, services[0].doneId);
          assert.equal(to.services[0].remaining, services[0].remaining);
          assert.deepEqual(notifications(), ['warn', 'warn']);
        });

        it('follow the engine when its monitored entry appears', async function () {
          await put([{ path: OTHER, runTime: 7200, runTimeTrip: 0 }]);
          const reminder = { name: 'Oil and filter', everyMonths: 12 };
          await call(`POST ${SERVICES}`, {
            path: OTHER,
            body: { ...reminder, done: { date: '2020-01-01' } },
          });
          const [{ services }] = await listed();
          run(MAIN, 60);
          await new Promise((r) => setTimeout(r, 50));
          const [from, to] = await listed();
          assert.equal(from.path, OTHER);
          assert.deepEqual(from.services, []);
          assert.equal(to.services[0].doneId, services[0].doneId);
          // It has run a minute since, which counts.
          assert.deepEqual([to.services[0].doneRunTime, to.runTime], [0, 60]);
          assert.deepEqual(notifications(), ['warn']);
          // Adding one to the entry that isn't sent would bring back two sets.
          const { status } = await call(`POST ${SERVICES}`, {
            path: OTHER,
            body: reminder,
          });
          assert.equal(status, 409);
          await plugin.stop();
          const file = await fs.readFile(path.join(tmpDir, 'engines.json'));
          const saved = JSON.parse(file).engines.paths;
          assert.deepEqual(
            saved.map((e) => e.services.length),
            [0, 1],
          );
        });

        it('can be put back after another entry took over', async function () {
          await put([{ path: OTHER, runTime: 7200, runTimeTrip: 0 }]);
          const add = (enginePath, name) =>
            call(`POST ${SERVICES}`, {
              path: enginePath,
              body: { name, everyHours: 10, done: { runTime: 3600 } },
            });
          await add(OTHER, 'Oil');
          const removal = await call(`DELETE ${SERVICES}/:service`, {
            path: OTHER,
            service: 'oil',
          });
          const { removalId } = removal.body;
          run(MAIN, 60);
          await new Promise((r) => setTimeout(r, 50));
          const [from, to] = await listed();
          assert.equal(from.removedService, null);
          assert.deepEqual(to.removedService, {
            id: 'oil',
            name: 'Oil',
            removalId,
          });
          const { body } = await call(`POST ${SERVICES}/:service/restore`, {
            path: MAIN,
            service: 'oil',
          });
          // Nine of the ten hours were left, and it has run a minute since.
          assert.equal(body.engine.services[0].remaining, 9 * 3600 - 60);
        });

        it('move before others can be added next to them', async function () {
          await put([{ path: OTHER, runTime: 7200, runTimeTrip: 0 }]);
          const add = async (enginePath, name) =>
            call(`POST ${SERVICES}`, {
              path: enginePath,
              query: {
                revision: (await listed()).find((e) => e.path === enginePath)
                  .revision,
              },
              body: { name, everyHours: 10 },
            });
          // Queued: adding Oil, then Belt to the entry that appears meanwhile.
          const oil = add(OTHER, 'Oil');
          await new Promise(setImmediate);
          run(MAIN, 60);
          const belt = add(MAIN, 'Belt');
          assert.deepEqual(
            [(await oil).status, (await belt).status],
            [200, 409],
          );
          await new Promise((r) => setTimeout(r, 50));
          await add(MAIN, 'Belt');
          assert.deepEqual(
            (await listed()).map((e) => e.services.map(({ id }) => id)),
            [[], ['oil', 'belt']],
          );
        });

        it('count what was run while the plugin was loading', async function () {
          run(MAIN, 60);
          await addOil();
          await put([
            { path: MAIN, runTime: 7200, runTimeTrip: 0 },
            { path: OTHER, runTime: 100, runTimeTrip: 0 },
          ]);
          const [{ services }] = await listed();
          await plugin.stop();
          plugin.start({ monitorPath: 'propulsion.*.state' });
          deltaCallback(makeDelta(OTHER, 'started', ts(0)));
          deltaCallback(makeDelta(OTHER, 'started', ts(60)));
          const [, to] = await listed();
          assert.equal(to.runTime, 160);
          assert.equal(to.services[0].remaining, services[0].remaining - 60);
        });

        it('count what an entry ran before it took over in a later session', async function () {
          await put([{ path: OTHER, runTime: 7200, runTimeTrip: 0 }]);
          await call(`POST ${SERVICES}`, {
            path: OTHER,
            body: { name: 'Oil', everyHours: 10 },
          });
          await plugin.stop();
          // As saved when stopped just before the reminders moved.
          const file = path.join(tmpDir, 'engines.json');
          const { engines } = JSON.parse(await fs.readFile(file));
          engines.paths.push({
            path: MAIN,
            runTime: 60,
            runTimeTrip: 60,
            startTotal: 0,
          });
          await fs.writeFile(file, JSON.stringify({ engines }));
          await start({ monitorPath: 'propulsion.*.state' });
          assert.equal((await listed())[0].services.length, 1);
          // Correcting the total doesn't change what was counted.
          const correct = (runTime) =>
            call('PATCH /engines/:path', { path: MAIN, body: { runTime } });
          assert.equal((await correct(60)).status, 200);
          assert.equal((await correct(30)).status, 200);
          await put([
            { path: OTHER, runTime: 7200, runTimeTrip: 0 },
            { path: MAIN, runTime: 20, runTimeTrip: 60 },
          ]);
          await plugin.stop();
          await start({});
          const [, to] = await listed();
          assert.equal(to.services[0].remaining, 10 * 3600 - 60);
        });

        it('count toward the number of engines that can be sent', async function () {
          run(MAIN, 60);
          await addOil();
          const others = (count) =>
            Array.from({ length: count }, (_, n) => ({
              path: `propulsion.e${n}.revolutions`,
              runTime: 1,
              runTimeTrip: 0,
            }));
          assert.deepEqual(await put(others(64)), [400, 'Too many engines']);
          assert.equal((await listed()).length, 1);
          assert.deepEqual(await put(others(63)), [200, 'OK']);
          assert.equal((await listed()).length, 64);
        });

        it('say which of two entries is sent to Signal K', async function () {
          run(MAIN, 60);
          await put([
            { path: MAIN, runTime: 60, runTimeTrip: 0 },
            { path: OTHER, runTime: 10, runTimeTrip: 0 },
          ]);
          const publishing = async () =>
            (await listed()).filter((e) => e.publishes).map((e) => e.path);
          assert.deepEqual(await publishing(), [MAIN]);
          await restart();
          assert.deepEqual(await publishing(), [OTHER]);
        });
      });

      it('rejects invalid reminders', async function () {
        run(MAIN, 60);
        const invalid = [
          {},
          { name: 'x' },
          { name: ' ', everyHours: 5 },
          { name: 'x', everyHours: 0 },
          { name: 'x', everyHours: '5' },
          { name: 'x', everyMonths: 1.5 },
          { name: 'x', everyHours: 5, done: { date: 'never' } },
          { name: 'x', everyHours: 5, done: { runTime: 'x' } },
        ];
        const results = await Promise.all(
          invalid.map((body) => call(`POST ${SERVICES}`, { path: MAIN, body })),
        );
        results.forEach(({ status }, i) =>
          assert.equal(status, 400, JSON.stringify(invalid[i])),
        );
        const missing = await call(`DELETE ${SERVICES}/:service`, {
          path: MAIN,
          service: 'nope',
        });
        assert.equal(missing.status, 404);
      });
    });

    it('declares access levels where the server supports them', async function () {
      const declared = {};
      const router = fakeRouter({});
      router.access = (level) =>
        Object.fromEntries(
          ['get', 'put', 'post'].map((method) => [
            method,
            (route) => {
              declared[`${method} ${route}`] = level;
            },
          ]),
        );
      plugin.registerWithRouter(router);
      assert.deepEqual(declared, {
        'get /engines': 'readonly',
        'post /engines/:path/trip/reset': 'readwrite',
        'post /engines/:path/trip/undo': 'readwrite',
        'post /engines/:path/services/:service/done': 'readwrite',
        'post /engines/:path/services/:service/undo': 'readwrite',
      });
    });
  });

  describe('switching the monitored path', function () {
    async function startWithStored(paths) {
      await fs.writeFile(
        path.join(tmpDir, 'engines.json'),
        JSON.stringify({
          engines: { paths, monitorPath: 'propulsion.*.revolutions' },
        }),
      );
      await start({ updateRate: 60, monitorPath: 'propulsion.*.state' });
      await new Promise((r) => setTimeout(r, 100));
    }

    async function hours() {
      const routes = {};
      plugin.registerWithRouter(fakeRouter(routes));
      const res = { json: sinon.stub() };
      await routes['GET /hours']({}, res);
      return res.json.firstCall.args[0].paths.map((p) => [p.path, p.runTime]);
    }

    it('carries the hours over', async function () {
      await startWithStored([
        { path: 'propulsion.main.revolutions', runTime: 500, runTimeTrip: 5 },
      ]);
      deltaCallback(makeDelta('propulsion.main.state', 'started', ts(0)));
      deltaCallback(makeDelta('propulsion.main.state', 'started', ts(60)));
      assert.deepEqual(await hours(), [['propulsion.main.state', 560]]);
    });

    it('publishes only the monitored one of two entries', async function () {
      await startWithStored([
        { path: 'propulsion.main.revolutions', runTime: 500, runTimeTrip: 5 },
        { path: 'propulsion.main.state', runTime: 7, runTimeTrip: 5 },
      ]);
      const totals = app.handleMessage
        .getCalls()
        .flatMap((c) => c.args[1].updates[0].values || [])
        .filter((v) => v.path === 'propulsion.main.runTime')
        .map((v) => v.value);
      assert.deepEqual(totals, [7]);
    });

    it('publishes the remaining entry when the monitored one is removed', async function () {
      await startWithStored([
        { path: 'propulsion.main.extra.state', runTime: 1, runTimeTrip: 1 },
        { path: 'propulsion.main.revolutions', runTime: 500, runTimeTrip: 5 },
        {
          path: 'propulsion.main.state',
          runTime: 7,
          runTimeTrip: 5,
          revision: 'r',
        },
      ]);
      const total = () =>
        app.handleMessage.lastCall.args[1].updates[0].values[0].value;
      const routes = {};
      plugin.registerWithRouter(fakeRouter(routes));
      await new Promise((resolve) => {
        routes['DELETE /engines/:path'](
          {
            params: { path: 'propulsion.main.state' },
            query: { revision: 'r' },
          },
          { json: resolve },
        );
      });
      assert.equal(total(), 1);
    });

    it('keeps both entries when removing one fails', async function () {
      const paths = [
        {
          path: 'propulsion.main.state',
          runTime: 7,
          runTimeTrip: 5,
          revision: 'r',
        },
        { path: 'propulsion.main.revolutions', runTime: 500, runTimeTrip: 5 },
      ];
      await startWithStored(paths);
      await fs.rm(tmpDir, { recursive: true });
      const routes = {};
      plugin.registerWithRouter(fakeRouter(routes));
      const status = sinon.stub();
      const removed = new Promise((resolve) => {
        const res = { status: status.returnsThis(), json: resolve };
        routes['DELETE /engines/:path'](
          {
            params: { path: 'propulsion.main.state' },
            query: { revision: 'r' },
          },
          res,
        );
      });
      await Promise.resolve();
      deltaCallback(makeDelta('propulsion.main.state', 'started', ts(0)));
      await removed;
      sinon.assert.calledWith(status, 500);
      assert.deepEqual(
        await hours(),
        paths.map((p) => [p.path, p.runTime]),
      );
      await fs.mkdir(tmpDir);
    });

    it('leaves files from older versions as they are, but adds the path', async function () {
      const file = path.join(tmpDir, 'engines.json');
      const paths = [
        { path: 'propulsion.main.state', runTime: 500, runTimeTrip: 5 },
      ];
      await fs.writeFile(file, JSON.stringify({ engines: { paths } }));
      // Two runs without any engine data, then a switch.
      await start(defaultOptions);
      assert.deepEqual(await hours(), [['propulsion.main.state', 500]]);
      await plugin.stop();
      const { engines } = JSON.parse(await fs.readFile(file));
      assert.equal(engines.monitorPath, 'propulsion.*.revolutions');
      await start({ updateRate: 60, monitorPath: 'propulsion.*.state' });
      await plugin.stop();
      await start(defaultOptions);
      assert.deepEqual(await hours(), [['propulsion.main.revolutions', 500]]);
    });

    it('does not bring back an engine that was removed', async function () {
      await startWithStored([
        { path: 'propulsion.main.revolutions', runTime: 500, runTimeTrip: 5 },
        {
          path: 'propulsion.main.state',
          runTime: 7,
          runTimeTrip: 5,
          revision: 'r',
        },
      ]);
      const routes = {};
      plugin.registerWithRouter(fakeRouter(routes));
      await new Promise((json) => {
        routes['DELETE /engines/:path'](
          {
            params: { path: 'propulsion.main.state' },
            query: { revision: 'r' },
          },
          { json },
        );
      });
      await plugin.stop();
      await start({ updateRate: 60, monitorPath: 'propulsion.*.state' });
      await new Promise((r) => setTimeout(r, 100));
      deltaCallback(makeDelta('propulsion.main.state', 'started', ts(0)));
      assert.deepEqual(await hours(), [
        ['propulsion.main.revolutions', 500],
        ['propulsion.main.state', 0],
      ]);
    });

    it('carries over even if restarted without waiting for the stop', async function () {
      await startWithStored([
        { path: 'propulsion.main.state', runTime: 7, runTimeTrip: 5 },
      ]);
      deltaCallback(makeDelta('propulsion.main.state', 'started', ts(0)));
      deltaCallback(makeDelta('propulsion.main.state', 'started', ts(60)));
      plugin.stop();
      plugin.start(defaultOptions);
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(await hours(), [['propulsion.main.revolutions', 67]]);
    });

    it('carries over even if restarted before the file was read', async function () {
      await fs.writeFile(
        path.join(tmpDir, 'engines.json'),
        JSON.stringify({
          engines: {
            paths: [
              {
                path: 'propulsion.main.revolutions',
                runTime: 500,
                runTimeTrip: 5,
              },
            ],
            monitorPath: 'propulsion.*.revolutions',
          },
        }),
      );
      plugin.start(defaultOptions);
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(60)));
      plugin.stop();
      plugin.start({ updateRate: 60, monitorPath: 'propulsion.*.state' });
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(await hours(), [['propulsion.main.state', 560]]);
    });

    it('prefers an engine already stored under the new path', async function () {
      await startWithStored([
        { path: 'propulsion.main.revolutions', runTime: 500, runTimeTrip: 5 },
        { path: 'propulsion.main.state', runTime: 7, runTimeTrip: 5 },
      ]);
      deltaCallback(makeDelta('propulsion.main.state', 'started', ts(0)));
      assert.deepEqual(await hours(), [
        ['propulsion.main.revolutions', 500],
        ['propulsion.main.state', 7],
      ]);
    });
  });

  describe('never loses stored hours', function () {
    const PORT = 'propulsion.port.revolutions';
    const entries = [
      { path: PORT, runTime: 4454280.5, runTimeTrip: 7200, running: false },
      { path: 'propulsion.stbd.revolutions', runTime: 3600000, runTimeTrip: 0 },
    ].map((entry) => ({ ...entry, time: '2026-10-04T09:15:00.000Z' }));
    const stored = JSON.stringify({ engines: { paths: entries } });
    const totals = [4454280.5, 3600000];
    let routes;

    beforeEach(function () {
      routes = {};
      plugin.registerWithRouter(fakeRouter(routes));
    });

    async function startWith(content) {
      await fs.writeFile(path.join(tmpDir, 'engines.json'), content);
      await start(defaultOptions);
    }
    const shown = () =>
      new Promise((json) => {
        routes['GET /engines']({}, { json });
      });
    const hours = async () => (await shown()).engines.map((e) => e.runTime);
    const change = ({ path: enginePath, revision }, body) =>
      new Promise((json) => {
        routes['PATCH /engines/:path'](
          { params: { path: enginePath }, query: { revision }, body },
          { json, status: () => ({ json }) },
        );
      });
    // The folder is read after the answer. So ask again, for up to 5 seconds.
    async function showsDamaged(expected, tries = 500) {
      const { damagedFile } = await shown();
      if (damagedFile === expected || !tries) {
        assert.equal(damagedFile, expected);
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
      await showsDamaged(expected, tries - 1);
    }
    // The content of the files kept next to engines.json, by their kind.
    async function kept(kind) {
      const names = await fs.readdir(tmpDir);
      return Promise.all(
        names
          .filter((name) => name.startsWith(`engines.json.${kind}-`))
          .map((name) => fs.readFile(path.join(tmpDir, name), 'utf-8')),
      );
    }

    it('keeps the file of an older version as it was', async function () {
      await startWith(stored);
      assert.deepEqual(await hours(), totals);
      assert.deepEqual(await kept('backup'), [stored]);
      assert.equal((await shown()).damagedFile, null);
      // Once per update.
      await plugin.stop();
      await start(defaultOptions);
      assert.deepEqual(await hours(), totals);
      assert.equal((await kept('backup')).length, 1);
    });

    // Loads the plugin with a function of fs/promises replaced by a stub.
    function stubFile(name) {
      const stub = sinon.stub(fs, name);
      const original = (...args) => stub.wrappedMethod.apply(fs, args);
      delete require.cache[require.resolve('../index')];
      // eslint-disable-next-line global-require
      plugin = require('../index')(app);
      plugin.registerWithRouter(fakeRouter(routes));
      return { stub, original, works: () => stub.callsFake(original) };
    }

    afterEach(function () {
      sinon.restore();
      delete require.cache[require.resolve('../index')];
    });

    it('replaces nothing if the old file cannot be kept', async function () {
      stubFile('copyFile').stub.rejects(new Error('disk full'));
      await startWith(stored);
      assert.deepEqual(await hours(), totals);
      const { savingBlocked, damagedFile } = await shown();
      assert.deepEqual([savingBlocked, damagedFile], [true, null]);
      await assert.rejects(plugin.stop(), /disk full/);
      const file = path.join(tmpDir, 'engines.json');
      assert.equal(await fs.readFile(file, 'utf-8'), stored);
    });

    it('saves nothing before the stored hours are read', async function () {
      const { stub, original } = stubFile('readFile');
      let finish;
      const reading = new Promise((started) => {
        stub.callsFake(async (...args) => {
          const content = await original(...args);
          await new Promise((resolve) => {
            finish = resolve;
            started();
          });
          return content;
        });
      });
      const file = path.join(tmpDir, 'engines.json');
      await fs.writeFile(file, stored);
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      plugin.start(defaultOptions);
      // An engine that is off reports as well. Its save would be due in 5 s.
      deltaCallback(makeDelta(PORT, 0, ts(0)));
      clock.tick(60000);
      clock.restore();
      await reading;
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(await original(file, 'utf-8'), stored);
      finish();
      assert.deepEqual(await hours(), totals);
      await plugin.stop();
      const { engines } = JSON.parse(await original(file, 'utf-8'));
      assert.deepEqual(
        engines.paths.map((e) => e.runTime),
        totals,
      );
    });

    it('names a copy only when it is complete', async function () {
      const { stub, original } = stubFile('copyFile');
      const names = [];
      stub.callsFake(async (from, to) => {
        await original(from, to);
        names.push(path.basename(to), ...(await fs.readdir(tmpDir)));
      });
      await startWith(stored);
      assert.deepEqual(names, [
        'engines.json.tmp',
        'engines.json',
        'engines.json.tmp',
      ]);
      assert.deepEqual(await kept('backup'), [stored]);
    });

    it('tells when saving fails, and when it works again', async function () {
      const { stub, original, works } = stubFile('writeFile');
      await original(path.join(tmpDir, 'engines.json'), stored);
      stub.rejects(new Error('disk full'));
      await start(defaultOptions);
      // The copy was made, but there was no room left for the new file.
      assert.deepEqual(await kept('backup'), [stored]);
      const { savingBlocked, engines } = await shown();
      assert.equal(savingBlocked, true);
      works();
      await change(engines[0], { name: 'P' });
      assert.equal((await shown()).savingBlocked, false);
    });

    it('keeps a reminder right if only the total is lost', async function () {
      const services = [
        {
          id: 'oil',
          name: 'Oil',
          everyHours: 100,
          doneRunTime: 4e6,
          doneOn: '2026-05-10',
        },
      ];
      const content = JSON.stringify({
        engines: { paths: [{ ...entries[0], services }] },
      });
      await startWith(content.replace('"runTime"', '"runTile"'));
      const [lost] = (await shown()).engines;
      assert.deepEqual([lost.runTime, lost.services[0].state], [0, 'due']);
      // The page asks to correct the total.
      await change(lost, { runTime: totals[0] });
      const [{ services: oil }] = (await shown()).engines;
      assert.equal(oil[0].remaining, 4e6 + 100 * 3600 - totals[0]);
    });

    it('starts without the warning if the last save failed', async function () {
      const { stub, original, works } = stubFile('writeFile');
      const { monitorPath } = defaultOptions;
      const content = JSON.stringify({
        engines: { paths: entries, monitorPath, version },
      });
      await original(path.join(tmpDir, 'engines.json'), content);
      await start(defaultOptions);
      stub.rejects(new Error('disk full'));
      deltaCallback(makeDelta(PORT, 100, ts(0)));
      await assert.rejects(plugin.stop(), /disk full/);
      works();
      await start(defaultOptions);
      assert.equal((await shown()).savingBlocked, false);
    });

    it('is not held up by braces in names', async function () {
      const name = '{'.repeat(40);
      const oil = {
        name,
        everyHours: 100,
        doneRunTime: 0,
        doneOn: '2026-05-10',
      };
      const services = Array.from({ length: 20 }, (_, i) => ({
        ...oil,
        id: `oil-${i}`,
      }));
      const paths = Array.from({ length: 200 }, (_, i) => ({
        ...entries[0],
        path: `propulsion.e${i}.revolutions`,
        services,
      }));
      const content = JSON.stringify({ engines: { paths } });
      const before = Date.now();
      await startWith(content.slice(0, -3));
      assert.ok(Date.now() - before < 3000);
      const { engines } = await shown();
      assert.equal(engines.length, 200);
      assert.equal(engines[199].services.length, 20);
    });

    it('looks again for a damaged file if that failed', async function () {
      await fs.writeFile(path.join(tmpDir, 'engines.json.corrupt-1'), '');
      const { stub, works } = stubFile('readdir');
      stub.rejects(new Error('too many open files'));
      await start(defaultOptions);
      assert.equal((await shown()).damagedFile, null);
      works();
      await showsDamaged('engines.json.corrupt-1');
    });

    const damaged = {
      'was cut off': [stored.slice(0, -20), totals],
      'was cut off in a total': [
        stored.slice(0, stored.indexOf('00000,')),
        [totals[0], 0],
      ],
      'has remains of an older one at its end': [`${stored}0Z"}]}}`, totals],
      'has one entry without a total': [
        stored.replace('3600000', 'null'),
        [totals[0], 0],
      ],
      'has a total twice': [
        stored.replace(
          '[',
          `[${JSON.stringify({ ...entries[0], runTime: 0 })},`,
        ),
        totals,
      ],
    };
    const pair = (first, second) =>
      `{"engines":{"paths":[{"runTime":${first},"path":"${PORT}"},{"path":"propulsion.stbd.revolutions","runTime":${second}`;
    Object.assign(damaged, {
      'was cut off and names a path last': [pair(3600, '7200,'), [3600, 7200]],
      'was cut off after a total in text': [
        pair('"4E6"', '"7200"'),
        [4e6, 7200],
      ],
      'was cut off in a total in text': [pair('1e-1', '"7200,'), [0.1, 0]],
      'was cut off in a total and is short': [pair(3600, '7200'), [3600, 0]],
      'was edited and has commas too many': [
        stored.replace(/([\d"])}/g, '$1 , }').replace(/}]/, '},\n]'),
        totals,
      ],
      'has a removed engine in its remains': [
        `${stored}${stored.slice(20).replace(/port/g, 'old')}`,
        totals,
      ],
      'was cut off and has an escaped key': [
        stored.replace('"path"', '"\\u0070ath"').slice(0, -1),
        totals,
      ],
      'is damaged right behind a total': [
        stored.replace('4454280.5,', '4454280.5,\0'),
        totals,
      ],
      'has a comma in a total': [
        stored.replace('4454280.5', '44,54280.5'),
        [0, totals[1]],
      ],
      'has a comma and a gap in a total': [
        stored.replace('4454280.5', `44,${' '.repeat(20)}280.5`),
        [0, totals[1]],
      ],
      'has an engine as text': [
        JSON.stringify({
          engines: {
            version,
            monitorPath: defaultOptions.monitorPath,
            paths: [entries[0], JSON.stringify(entries[1])],
          },
        }),
        [totals[0]],
      ],
      'is damaged behind a total': [stored.replace('7200,', '72\0\0"'), totals],
      'is damaged in the middle': [
        stored.replace('4454280.5,', '44\0\0"'),
        [0, 3600000],
      ],
      'has a trip that cannot be read': [
        JSON.stringify({
          engines: {
            version,
            monitorPath: defaultOptions.monitorPath,
            paths: [entries[0], { ...entries[1], runTimeTrip: null }],
          },
        }),
        totals,
      ],
    });
    Object.entries(damaged).forEach(([name, [content, expected]]) => {
      it(`reads what it can and tells if the file ${name}`, async function () {
        await startWith(content);
        assert.deepEqual(await hours(), expected);
        assert.deepEqual(await kept('corrupt'), [content]);
        const { damagedFile } = await shown();
        assert.match(damagedFile, /^engines\.json\.corrupt-\d+$/);
        // Also after a restart, until somebody deletes the old file.
        await plugin.stop();
        await start(defaultOptions);
        assert.deepEqual(await hours(), expected);
        assert.equal((await shown()).damagedFile, damagedFile);
        await fs.rm(path.join(tmpDir, damagedFile));
        await showsDamaged(null);
      });
    });

    // What the plugin saves for this content, cut off in the last engine.
    async function savedAndCut(content) {
      await startWith(content);
      await plugin.stop();
      const file = path.join(tmpDir, 'engines.json');
      const saved = await fs.readFile(file, 'utf-8');
      return saved.slice(0, saved.lastIndexOf('"running"'));
    }

    const { monitorPath: before } = defaultOptions;
    const switched = {
      'is cut off': () => savedAndCut(stored),
      'names the old one behind the damage': () =>
        JSON.stringify({
          engines: { paths: entries, monitorPath: before },
        }).replace('7200', '72\0'),
    };
    Object.entries(switched).forEach(([name, damage]) => {
      it(`moves hours to a new setting if the file ${name}`, async function () {
        const content = await damage();
        await fs.writeFile(path.join(tmpDir, 'engines.json'), content);
        await start({ ...defaultOptions, monitorPath: 'propulsion.*.state' });
        const { engines, damagedFile } = await shown();
        assert.ok(damagedFile);
        assert.deepEqual(
          engines.map((e) => [e.path, e.runTime]),
          [
            ['propulsion.port.state', totals[0]],
            ['propulsion.stbd.state', totals[1]],
          ],
        );
      });
    });

    it('moves nothing if a damaged file has the same setting', async function () {
      const other = { ...entries[0], path: 'propulsion.gen.state' };
      const paths = [...entries, other];
      const content = JSON.stringify({ engines: { paths } });
      await startWith(await savedAndCut(content));
      const { engines, damagedFile } = await shown();
      assert.ok(damagedFile);
      assert.deepEqual(
        engines.map((e) => e.path),
        paths.map((e) => e.path),
      );
    });

    // Every third place, because all of them take long on a slow disk.
    it('never reads a wrong total, wherever a file was cut off', async function () {
      this.timeout(20000);
      const reminder = (id) => ({
        id,
        name: `${id} "x", {y} [z] \\`,
        everyHours: 100,
        doneRunTime: 4e6,
        doneOn: '2026-05-10',
      });
      const services = ['oil', 'belt', 'filter'].map(reminder);
      const lastTrip = {
        id: 't',
        runTime: 99,
        endedAt: '2026-10-04T09:15:00Z',
      };
      const name = 'Volvo "D2" {left},';
      const paths = entries.map((e) => ({ ...e, name, lastTrip, services }));
      const { monitorPath } = defaultOptions;
      const content = JSON.stringify({
        engines: { paths, monitorPath, version },
      });
      const file = path.join(tmpDir, 'engines.json');
      const ends = paths.map(
        (e) => content.indexOf(JSON.stringify(e)) + JSON.stringify(e).length,
      );
      for (let cut = 0; cut < content.length; cut += 3) {
        /* eslint-disable no-await-in-loop */
        await fs.writeFile(file, content.slice(0, cut));
        plugin.start(defaultOptions);
        const { engines, damagedFile } = await shown();
        assert.ok(damagedFile, `not told at ${cut}`);
        engines.forEach((engine, i) => {
          const whole = cut >= ends[i];
          const expected = whole ? [totals[i]] : [0, totals[i]];
          assert.ok(
            expected.includes(engine.runTime),
            `${engine.runTime} at ${cut}`,
          );
          if (whole) assert.equal(engine.services.length, 3, `at ${cut}`);
          // Reminders before the cut are kept.
          const complete = services.filter((service) => {
            const text = JSON.stringify(service);
            const from = content.indexOf(engine.path);
            return content.indexOf(text, from) + text.length <= cut;
          });
          assert.ok(engine.services.length >= complete.length, `at ${cut}`);
        });
        assert.ok(engines.length >= ends.filter((end) => end <= cut).length);
        await plugin.stop();
        await fs.rm(tmpDir, { recursive: true });
        await fs.mkdir(tmpDir);
        /* eslint-enable no-await-in-loop */
      }
    });

    const oil = { id: 'oil', name: 'Oil', everyHours: 100, doneRunTime: 0 };
    const unreadable = {
      'is incomplete': [{ id: 'oil' }],
      'is not in a list': { ...oil, doneOn: '2026-05-10' },
      'looks like an empty list': { ...oil, length: 0 },
    };
    Object.entries(unreadable).forEach(([name, services]) => {
      it(`keeps the file if a reminder in it ${name}`, async function () {
        const paths = [{ ...entries[0], services }];
        const { monitorPath } = defaultOptions;
        const content = JSON.stringify({
          engines: { paths, monitorPath, version },
        });
        await startWith(content);
        assert.deepEqual(await kept('corrupt'), [content]);
        assert.match((await shown()).damagedFile, /corrupt/);
      });
    });

    it('names the kept file as soon as it could be kept', async function () {
      const { stub, works } = stubFile('copyFile');
      stub.rejects(new Error('disk full'));
      const content = stored.slice(0, -20);
      await startWith(content);
      const before = await shown();
      assert.equal(before.savingBlocked, true);
      works();
      const { revision } = before.engines[0];
      await new Promise((json) => {
        routes['PATCH /engines/:path'](
          { params: { path: PORT }, query: { revision }, body: { name: 'P' } },
          { json, status: () => ({ json }) },
        );
      });
      const after = await shown();
      assert.equal(after.savingBlocked, false);
      assert.match(after.damagedFile, /^engines\.json\.corrupt-/);
      assert.deepEqual(await kept('corrupt'), [content]);
    });

    it('tells if the file is empty', async function () {
      await startWith('');
      assert.deepEqual(await hours(), []);
      assert.match((await shown()).damagedFile, /corrupt/);
    });

    it('reads totals that were stored as text', async function () {
      const text = stored.replace(/("runTime\w*"):([\d.]+)/g, '$1:"$2"');
      await startWith(text);
      assert.deepEqual(await hours(), totals);
      assert.equal((await shown()).damagedFile, null);
    });
  });

  it('sets an unreadable engines file aside before saving again', async function () {
    const file = path.join(tmpDir, 'engines.json');
    const kept = async () => {
      const names = await fs.readdir(tmpDir);
      const name = names.find((item) => item.includes('.corrupt-'));
      return name && fs.readFile(path.join(tmpDir, name), 'utf-8');
    };
    const broken = ['{"engines": {"paths": [{"runTi', '{"hours": 5}'];
    for (let i = 0; i < broken.length; i += 1) {
      /* eslint-disable no-await-in-loop */
      await fs.writeFile(file, broken[i]);
      plugin.start(defaultOptions);
      await new Promise((r) => setTimeout(r, 100));
      deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
      await plugin.stop();
      assert.equal(await kept(), broken[i]);
      assert.match(await fs.readFile(file, 'utf-8'), /propulsion.main/);
      await fs.rm(tmpDir, { recursive: true });
      await fs.mkdir(tmpDir);
      /* eslint-enable no-await-in-loop */
    }
  });

  it('repairs duplicate entries and impossible times in the file', async function () {
    const main = 'propulsion.main.revolutions';
    const entry = { path: main, runTime: 5, runTimeTrip: 5, time: 'x' };
    await fs.writeFile(
      path.join(tmpDir, 'engines.json'),
      JSON.stringify({
        engines: { paths: [entry, { ...entry, runTime: 9 }, null] },
      }),
    );
    const routes = {};
    plugin.registerWithRouter(fakeRouter(routes));
    await start(defaultOptions);
    const { engines } = await new Promise((resolve) => {
      routes['GET /engines']({}, { json: resolve });
    });
    assert.deepEqual(
      engines.map((e) => e.runTime),
      [9], // the most hours, so that none are lost
    );
    assert.ok(Number.isFinite(Date.parse(engines[0].lastRun)));
  });

  it('answers even if something unexpected goes wrong', async function () {
    const routes = {};
    plugin.registerWithRouter(fakeRouter(routes));
    await start(defaultOptions);
    deltaCallback(makeDelta('propulsion.main.revolutions', 0, ts(0)));
    const status = await new Promise((resolve) => {
      const res = {
        status(code) {
          resolve(code);
          return res;
        },
        json() {},
      };
      const req = {
        params: { path: 'propulsion.main.revolutions' },
        get body() {
          throw new Error('unexpected');
        },
      };
      routes['POST /engines/:path/trip/reset'](req, res);
    });
    assert.equal(status, 500);
  });

  it('keeps when an engine last ran if it reports as stopped', async function () {
    const main = 'propulsion.main.revolutions';
    const time = '2026-01-05T10:00:00.000Z';
    await fs.writeFile(
      path.join(tmpDir, 'engines.json'),
      JSON.stringify({
        engines: { paths: [{ path: main, runTime: 5, runTimeTrip: 5, time }] },
      }),
    );
    const routes = {};
    plugin.registerWithRouter(fakeRouter(routes));
    await start(defaultOptions);
    deltaCallback(makeDelta(main, 0, ts(0))); // before the stored hours are in
    const { engines } = await new Promise((resolve) => {
      routes['GET /engines']({}, { json: resolve });
    });
    assert.equal(engines[0].lastRun, time);
  });

  describe('starting', function () {
    const MAIN = 'propulsion.main.revolutions';
    let routes;
    let read;
    let write;

    beforeEach(async function () {
      await fs.writeFile(
        path.join(tmpDir, 'engines.json'),
        JSON.stringify({
          engines: { paths: [{ path: MAIN, runTime: 500, runTimeTrip: 5 }] },
        }),
      );
      // Reading the file waits until finish() is called.
      const original = fs.readFile;
      read = sinon.stub(fs, 'readFile');
      read.callsFake(async (...args) => {
        await new Promise((resolve) => {
          read.finish = resolve;
        });
        return original.apply(fs, args);
      });
      write = sinon.stub(fs, 'writeFile').callThrough();
      delete require.cache[require.resolve('../index')];
      // eslint-disable-next-line global-require
      plugin = require('../index')(app);
      routes = {};
      plugin.registerWithRouter(fakeRouter(routes));
      plugin.start(defaultOptions);
      await new Promise((r) => setTimeout(r, 10));
    });

    afterEach(function () {
      read.restore();
      write.restore();
      delete require.cache[require.resolve('../index')];
    });

    async function stored() {
      read.restore();
      const file = await fs.readFile(path.join(tmpDir, 'engines.json'));
      return JSON.parse(file).engines.paths.map((p) => [p.path, p.runTime]);
    }

    it('adds what was counted before the stored hours were in', async function () {
      const list = new Promise((resolve) => {
        routes['GET /engines']({}, { json: resolve });
      });
      deltaCallback(makeDelta(MAIN, 100, ts(0)));
      deltaCallback(makeDelta(MAIN, 100, ts(60)));
      deltaCallback(makeDelta('propulsion.port.revolutions', 0, ts(0)));
      read.finish();
      assert.deepEqual(
        (await list).engines.map((e) => [e.id, e.runTime, e.running]),
        [
          ['main', 560, true],
          ['port', 0, false],
        ],
      );
    });

    it('names the path in an older file even when stopped before it was read', async function () {
      const stopped = plugin.stop();
      read.finish();
      await stopped;
      plugin.start({ updateRate: 60, monitorPath: 'propulsion.*.state' });
      await new Promise((r) => setTimeout(r, 10));
      read.finish();
      const { engines } = await new Promise((json) => {
        routes['GET /engines']({}, { json });
      });
      assert.deepEqual(
        engines.map((e) => [e.path, e.runTime]),
        [['propulsion.main.state', 500]],
      );
    });

    it('tries again to name the path when that fails while stopping', async function () {
      const file = path.join(tmpDir, 'engines.json');
      write.onFirstCall().rejects(new Error('disk full'));
      const stopped = plugin.stop();
      read.finish();
      await stopped;
      assert.equal(write.callCount, 2);
      read.restore();
      const { engines } = JSON.parse(await fs.readFile(file));
      assert.equal(engines.monitorPath, 'propulsion.*.revolutions');
      assert.equal(engines.paths[0].runTime, 500);
    });

    it('tells when the path cannot be named while stopping', async function () {
      write.rejects(new Error('disk full'));
      const stopped = plugin.stop();
      read.finish();
      await assert.rejects(stopped, /disk full/);
    });

    it('names the path later when that fails while running', async function () {
      const file = path.join(tmpDir, 'engines.json');
      write.onFirstCall().rejects(new Error('disk full'));
      read.finish();
      await new Promise((json) => {
        routes['GET /engines']({}, { json });
      });
      await plugin.stop();
      read.restore();
      const { engines } = JSON.parse(await fs.readFile(file));
      assert.equal(engines.monitorPath, 'propulsion.*.revolutions');
    });

    it('still saves the stored hours when stopped before they are in', async function () {
      deltaCallback(makeDelta(MAIN, 100, ts(0)));
      deltaCallback(makeDelta(MAIN, 100, ts(60)));
      app.handleMessage.resetHistory();
      const stopped = plugin.stop();
      read.finish();
      await stopped;
      assert.deepEqual(await stored(), [[MAIN, 560]]);
      assert.equal(app.handleMessage.called, false);
      const res = { status: sinon.stub().returnsThis(), json: sinon.stub() };
      await routes['GET /hours']({}, res);
      sinon.assert.calledWith(res.status, 503);
      const refused = await new Promise((resolve) => {
        const put = {
          status(code) {
            resolve(code);
            return put;
          },
          json() {},
        };
        routes['PUT /hours']({ body: { paths: [] } }, put);
      });
      assert.equal(refused, 503);
    });
  });

  it('does not save over an unreadable file it could not keep', async function () {
    const file = path.join(tmpDir, 'engines.json');
    // A folder in its place can't be read as a file or replaced by one.
    await fs.mkdir(file);
    await fs.writeFile(path.join(file, 'hours'), '42');
    const move = sinon.stub(fs, 'rename').rejects(new Error('denied'));
    delete require.cache[require.resolve('../index')];
    // eslint-disable-next-line global-require
    plugin = require('../index')(app);
    await start(defaultOptions);
    await new Promise((r) => setTimeout(r, 100));
    deltaCallback(makeDelta('propulsion.main.revolutions', 100, ts(0)));
    const written = sinon.spy(fs, 'writeFile');
    await assert.rejects(plugin.stop(), /denied/);
    assert.equal(written.called, false);
    assert.equal(move.alwaysCalledWith(file), true);
    move.restore();
    written.restore();
    delete require.cache[require.resolve('../index')];
    assert.equal(await fs.readFile(path.join(file, 'hours'), 'utf-8'), '42');
  });

  it('tells the admin UI what it is doing', async function () {
    app.setPluginStatus = sinon.stub();
    await start(defaultOptions);
    assert.match(app.setPluginStatus.lastCall.args[0], /^Waiting for engine/);
    deltaCallback(makeDelta('propulsion.main.revolutions', 1, ts(0)));
    assert.equal(
      app.setPluginStatus.lastCall.args[0],
      'Logging hours for main',
    );
  });
});
