const { strict: assert } = require('assert');
const {
  createId,
  describeService,
  loadServices,
  parseDone,
} = require('../lib/service');

const HOUR = 3600;

describe('service reminders', function () {
  const now = Date.parse('2026-06-15T00:00:00Z');
  const base = {
    id: 'oil',
    name: 'Oil',
    everyHours: 100,
    everyMonths: 12,
    doneRunTime: 1000 * HOUR,
    doneAt: '2026-06-01T00:00:00.000Z',
  };
  const describeAt = (changes, hours, at = now) =>
    describeService({ ...base, ...changes }, hours * HOUR, at);

  it('goes by hours or date, whichever comes first', function () {
    assert.equal(describeAt({}, 1050).state, 'ok');
    assert.equal(describeAt({}, 1050).remaining, 50 * HOUR);
    assert.equal(describeAt({}, 1090).state, 'soon');
    assert.equal(describeAt({}, 1100).state, 'due');
    assert.equal(describeAt({}, 1130).remaining, -30 * HOUR);
    assert.equal(describeAt({}, 1130).progress, 1);
    const soon = Date.parse('2027-05-15T00:00:00Z');
    assert.equal(describeAt({}, 1000, soon).state, 'soon');
    assert.equal(
      describeAt({}, 1000, Date.parse('2027-06-01T00:00:00Z')).state,
      'due',
    );
  });

  it('works with hours only and date only', function () {
    const hours = describeAt({ everyMonths: null }, 1050);
    assert.equal(hours.dueAt, null);
    const date = describeAt({ everyHours: null }, 99999);
    assert.equal(date.remaining, null);
    assert.equal(date.state, 'ok');
    assert.equal(date.dueAt, '2027-06-01T00:00:00.000Z');
  });

  it('keeps month ends inside the month', function () {
    const { dueAt } = describeAt(
      { everyMonths: 1, doneAt: '2027-01-31T10:00:00.000Z' },
      1000,
    );
    assert.equal(dueAt, '2027-02-28T10:00:00.000Z');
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
      { ...base, doneAt: '+275760-09-13T00:00:00.000Z' },
      { ...base, name: 5 },
      { ...base, doneAt: 'x' },
      { ...base, doneRunTime: null },
      { ...base },
    ];
    const last = { id: 'a', doneRunTime: 5, doneAt: base.doneAt };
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
    const doneAt = new Date(now).toISOString();
    assert.deepEqual(parse(undefined), { doneRunTime: 100 * HOUR, doneAt });
    assert.deepEqual(parse({ runTime: 5, date: '2026-01-02' }), {
      doneRunTime: 5,
      doneAt: '2026-01-02T00:00:00.000Z',
    });
    [
      'yesterday',
      5,
      [],
      { runTime: '5' },
      { runTime: 101 * HOUR },
      { date: 'x' },
      { date: '+275760-09-13' },
      { date: '0026-06-01' },
    ].forEach((body) => assert.equal(parse(body), null, JSON.stringify(body)));
  });
});
