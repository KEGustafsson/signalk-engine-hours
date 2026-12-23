const { strict: assert } = require('assert');
const {
  createId,
  describeService,
  loadServices,
  parseDone,
} = require('../lib/service');

const HOUR = 3600;

describe('service reminders', function () {
  const at = (...date) => new Date(...date).getTime();
  const now = at(2026, 5, 15, 12);
  const base = {
    id: 'oil',
    name: 'Oil',
    everyHours: 100,
    everyMonths: 12,
    doneRunTime: 1000 * HOUR,
    doneOn: '2026-06-01',
  };
  const describeAt = (changes, hours, when = now) =>
    describeService({ ...base, ...changes }, hours * HOUR, when);

  it('goes by hours or date, whichever comes first', function () {
    assert.equal(describeAt({}, 1050).state, 'ok');
    assert.equal(describeAt({}, 1050).remaining, 50 * HOUR);
    assert.equal(describeAt({}, 1090).state, 'soon');
    assert.equal(describeAt({}, 1100).state, 'due');
    assert.equal(describeAt({}, 1130).remaining, -30 * HOUR);
    assert.equal(describeAt({}, 1130).progress, 1.3);
    const soon = at(2027, 4, 15);
    assert.equal(describeAt({}, 1000, soon).state, 'soon');
    // Due for the whole of the day, in the boat's own time zone.
    assert.equal(describeAt({}, 1000, at(2027, 4, 31, 23, 59)).state, 'soon');
    assert.equal(describeAt({}, 1000, at(2027, 5, 1)).state, 'due');
  });

  it('works with hours only and date only', function () {
    const hours = describeAt({ everyMonths: null }, 1050);
    assert.equal(hours.dueOn, null);
    const date = describeAt({ everyHours: null }, 99999);
    assert.equal(date.remaining, null);
    assert.equal(date.state, 'ok');
    assert.equal(date.dueOn, '2027-06-01');
  });

  it('keeps month ends inside the month', function () {
    const dueOn = (doneOn, everyMonths) =>
      describeAt({ doneOn, everyMonths }, 1000).dueOn;
    assert.equal(dueOn('2027-01-31', 1), '2027-02-28');
    assert.equal(dueOn('2027-12-31', 2), '2028-02-29');
    assert.equal(dueOn('2026-03-31', 600), '2076-03-31');
  });

  it('makes readable, unique ids', function () {
    assert.equal(createId('Öljy ja suodatin', []), 'oljy-ja-suodatin');
    assert.equal(createId('Oil', [{ id: 'oil' }, { id: 'oil-2' }]), 'oil-3');
    assert.equal(createId('油', []), 'service');
  });

  it('drops damaged reminders from the stored file', function () {
    const bad = [
      null,
      { ...base, id: '../x' },
      { ...base, id: undefined },
      { ...base, doneOn: '2026-02-31' },
      { ...base, name: 5 },
      { ...base, doneOn: 'x' },
      { ...base, doneRunTime: null },
      { ...base },
    ];
    const last = {
      id: 'a',
      doneRunTime: 5,
      doneOn: base.doneOn,
      endedAt: '2026-06-01T10:00:00.000Z',
    };
    const good = { ...base, doneId: 'b', lastDone: last };
    assert.deepEqual(loadServices([good, ...bad]), [good]);
    assert.deepEqual(loadServices('x'), []);
  });

  it('gives an interval a new id if the stored one is damaged', function () {
    const [service] = loadServices([
      { ...base, doneId: 5, lastDone: { id: 'a', doneRunTime: 'x' } },
    ]);
    assert.match(service.doneId, /^[0-9a-f]{16}$/);
    assert.equal(service.lastDone, null);
  });

  it('accepts only a sensible time for when a job was last done', function () {
    const parse = (body) => parseDone(body, { runTime: 100 * HOUR }, now);
    assert.deepEqual(parse(undefined), {
      doneRunTime: 100 * HOUR,
      doneOn: '2026-06-15',
    });
    assert.deepEqual(parse({ runTime: 5, date: '2026-01-02' }), {
      doneRunTime: 5,
      doneOn: '2026-01-02',
    });
    // Tomorrow has already begun further east.
    assert.equal(parse({ date: '2026-06-16' }).doneOn, '2026-06-16');
    [
      'yesterday',
      5,
      [],
      { runTime: '5' },
      { runTime: 101 * HOUR },
      { runTime: -1.7e308 },
      { date: 'x' },
      { date: '2026-06-17' },
      { date: '2026-02-31' },
      { date: '2026-06-01T10:00:00Z' },
      { date: '+275760-09-13' },
      { date: '0026-06-01' },
    ].forEach((body) => assert.equal(parse(body), null, JSON.stringify(body)));
  });

  it('allows tomorrow, also on the nights the clocks change', function () {
    const zone = process.env.TZ;
    const accepts = (...date) => {
      const parse = (day) =>
        parseDone({ date: day }, { runTime: 0 }, at(...date));
      return (days) => days.map((day) => !!parse(day));
    };
    try {
      process.env.TZ = 'America/New_York';
      const spring = accepts(2026, 2, 7, 23, 30);
      assert.deepEqual(spring(['2026-03-08', '2026-03-09']), [true, false]);
      const autumn = accepts(2026, 10, 1, 0, 30);
      assert.deepEqual(autumn(['2026-11-02', '2026-11-03']), [true, false]);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});
