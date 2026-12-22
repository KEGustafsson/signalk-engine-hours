const { strict: assert } = require('assert');
const { dayOf } = require('../lib/dates');
const history = require('../lib/history');

const HOUR = 3600;

describe('usage history', function () {
  const now = new Date(2026, 5, 30, 12).getTime();
  const daysAgo = (n) => dayOf(new Date(2026, 5, 30 - n, 12));

  it('adds running time to its calendar day', function () {
    const days = {};
    const at = (h) => new Date(2026, 5, 1, h).toISOString();
    history.addRunTime(days, at(1), 60);
    history.addRunTime(days, at(23), 30);
    history.addRunTime(days, at(25), 10);
    history.addRunTime(days, at(5), 0);
    assert.deepEqual(days, { '2026-06-01': 90, '2026-06-02': 10 });
  });

  it('leaves out days from before the clock was set', function () {
    const days = {};
    history.addRunTime(days, '1970-01-01T00:05:00.000Z', 60);
    assert.deepEqual(days, {});
  });

  it('forgets the oldest days after five years', function () {
    const days = {};
    for (let i = 0; i < 1840; i += 1) {
      history.addRunTime(days, new Date(2020, 0, 1 + i, 12).toISOString(), 1);
    }
    assert.equal(Object.keys(days).length, 1830);
    assert.equal(Object.keys(days)[0], '2020-01-11');
  });

  it('finds the recent pace once there is enough to go on', function () {
    assert.equal(history.pace({}, now), null);
    assert.equal(history.pace({ [daysAgo(5)]: 50 * HOUR }, now), null);
    assert.equal(history.pace({ [daysAgo(20)]: 60 }, now), null);
    // 20 days recorded, 40 hours: two hours a day.
    assert.equal(
      history.pace({ [daysAgo(19)]: 10 * HOUR, [daysAgo(1)]: 30 * HOUR }, now),
      2 * HOUR,
    );
    // Older than a quarter doesn't count.
    assert.equal(
      history.pace(
        { [daysAgo(200)]: 999 * HOUR, [daysAgo(3)]: 90 * HOUR },
        now,
      ),
      HOUR,
    );
  });

  it('forecasts a date from the pace', function () {
    assert.equal(history.forecast(20 * HOUR, 2 * HOUR, now), '2026-07-10');
    assert.equal(history.forecast(0, HOUR, now), null);
    assert.equal(history.forecast(null, HOUR, now), null);
    assert.equal(history.forecast(HOUR, null, now), null);
    assert.equal(history.forecast(5000 * HOUR, HOUR, now), null);
  });

  it('changes only the latest log entry for a job', function () {
    const service = { id: 'oil', name: 'Oil', doneOn: '2026-01-05' };
    const entry = { service: 'oil', date: '2026-01-05', text: 'Oil' };
    const log = [
      { ...entry, runTime: 1 },
      { ...entry, runTime: 2 },
      { ...entry, service: 'belt', runTime: 3 },
    ];
    const runTimes = (changed) => changed.map((item) => item.runTime);
    const done = { doneRunTime: 9, doneOn: '2026-01-06' };
    const change = (how) => history.logDone(log, service, done, how);
    assert.deepEqual(runTimes(change('undo')), [1, 3]);
    assert.deepEqual(runTimes(change('correct')), [1, 9, 3]);
    assert.deepEqual(runTimes(change('add')), [1, 2, 3, 9]);
    assert.deepEqual(runTimes(log), [1, 2, 3]);
  });

  it('drops damaged history from the stored file', function () {
    assert.deepEqual(
      history.loadDays({
        '2026-01-02': 5,
        '2026-13-45': 5,
        x: 5,
        '2026-01-03': 'x',
      }),
      { '2026-01-02': 5 },
    );
    assert.deepEqual(history.loadDays([1]), {});
    const good = { date: '2026-01-01', runTime: 5, text: 'Oil' };
    assert.deepEqual(
      history.loadLog([
        good,
        null,
        { ...good, date: 'x' },
        { ...good, text: 1 },
      ]),
      [good],
    );
  });
});
