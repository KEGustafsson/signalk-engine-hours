const { strict: assert } = require('assert');

describe('web app formatting', function () {
  let format;

  before(async function () {
    // The web app is ES modules; the plugin and its tests are CommonJS.
    format = await import('../public/format.js');
  });

  it('turns engine ids into readable names', function () {
    const name = (id) => format.engineName({ id });
    assert.equal(name('port'), 'Port');
    assert.equal(name('0'), 'Engine 0');
    assert.equal(name('genSet_1'), 'Gen set 1');
    assert.equal(name('engine2'), 'Engine 2');
    assert.equal(name('constructor'), 'Constructor');
    assert.equal(name(''), 'Engine');
    assert.equal(format.engineName({ id: 'port', name: 'Volvo' }), 'Volvo');
  });

  it('orders port, others, starboard', function () {
    const ids = ['starboard', 'main', 'port'].map((id) => ({ id }));
    assert.deepEqual(
      ids.sort(format.byPosition).map((e) => e.id),
      ['port', 'main', 'starboard'],
    );
  });

  it('shows meter digits without rounding up', function () {
    assert.deepEqual(format.meterDigits(42.78 * 3600), {
      padding: '000',
      whole: '42',
      tenth: '7',
    });
    assert.deepEqual(format.meterDigits(359999), {
      padding: '000',
      whole: '99',
      tenth: '9',
    });
    assert.equal(format.meterDigits(0.3 * 3600).tenth, '3');
    assert.equal(format.meterDigits(123456 * 3600).padding, '');
    assert.equal(format.meterDigits(undefined).whole, '0');
  });

  it('writes durations in hours and minutes', function () {
    assert.equal(format.duration(4213 * 3600 + 1260, 'en'), '4,213 h 21 min');
    assert.equal(format.duration(59, 'en'), '0 h 0 min');
  });

  it('describes how long ago an engine ran', function () {
    const now = Date.parse('2026-12-22T12:00:00Z');
    const ago = (iso) => format.ago(iso, now);
    assert.equal(ago('2026-12-22T11:59:30Z'), 'just now');
    assert.equal(ago('2026-12-22T11:30:00Z'), '30 minutes ago');
    assert.equal(ago('2026-12-22T09:00:00Z'), '3 hours ago');
    assert.equal(ago('2026-12-20T12:00:00Z'), '2 days ago');
    assert.equal(ago('2026-06-22T12:00:00Z'), '6 months ago');
    assert.equal(ago('2023-12-22T12:00:00Z'), '3 years ago');
    assert.equal(ago('nonsense'), '');
  });

  it('says when service is due', function () {
    const when = (state, hours, dueOn = null) =>
      format.serviceWhen(
        { state, remaining: hours === null ? null : hours * 3600, dueOn },
        '2026-06-01',
      );
    // "9,5" in many languages, and other digits in some
    const h = (hours) => `${new Intl.NumberFormat().format(hours)} h`;
    assert.equal(when('ok', 40.9), `In ${h(40)}`);
    assert.equal(when('soon', 9.57, '2026-08-30'), `In ${h(9.5)} or 3 months`);
    assert.equal(when('ok', null, '2026-06-22'), 'In 3 weeks');
    assert.equal(when('ok', null, '2026-06-02'), 'In 1 day');
    assert.equal(when('due', 0), 'Due now');
    assert.equal(when('due', null, '2026-06-01'), 'Due now');
    assert.equal(when('due', -12, '2026-07-11'), `Overdue by ${h(12)}`);
    assert.equal(
      when('due', -12, '2026-05-29'),
      `Overdue by ${h(12)} and 3 days`,
    );
  });

  it('uses the forecast date once the pace is known', function () {
    const h40 = `${new Intl.NumberFormat().format(40)} h`;
    const today = '2026-06-01';
    const service = {
      state: 'ok',
      remaining: 40 * 3600,
      dueOn: null,
      expectedOn: '2026-07-14',
    };
    assert.equal(
      format.serviceWhen(service, today),
      `In ${h40}, around 14 Jul`,
    );
    const nextYear = { ...service, expectedOn: '2027-03-02' };
    assert.equal(
      format.serviceWhen(nextYear, today),
      `In ${h40}, around 2 Mar 2027`,
    );
    const dateFirst = { ...nextYear, dueOn: '2026-09-01' };
    assert.equal(
      format.serviceWhen(dateFirst, today),
      `In 3 months, ${h40} left`,
    );
  });

  it('sums up usage', function () {
    const use = format.summarize(
      {
        '2025-12-30': 100,
        '2026-05-31': 40,
        '2026-06-01': 10,
        '2026-06-30': 5,
      },
      '2026-06-30',
    );
    assert.equal(use.first, '2025-12-30');
    assert.equal(use.last30, 15);
    assert.equal(use.thisYear, 55);
    assert.deepEqual(
      use.months.map((m) => [m.label, m.seconds]),
      [
        ['Jun 2026', 15],
        ['May 2026', 40],
        ['Apr 2026', 0],
        ['Mar 2026', 0],
        ['Feb 2026', 0],
        ['Jan 2026', 0],
        ['Dec 2025', 100],
      ],
    );
    assert.equal(format.summarize({}, '2026-06-30').first, null);
  });

  it('exports history as a spreadsheet', function () {
    const history = {
      days: { '2026-06-02': 5400, '2026-06-01': 3600 },
      log: [
        { date: '2026-06-01', runTime: 7200, text: 'Oil, "filter"' },
        { date: '2026-06-03', runTime: 7200, text: '=1+1' },
      ],
    };
    const csv = format.toCsv(history, '.');
    assert.deepEqual(csv.split('\r\n'), [
      'Date,Event,Hours run,Engine total',
      '2026-06-01,Running,1.00,',
      '2026-06-01,"Oil, ""filter""",,2.00',
      '2026-06-02,Running,1.50,',
      "2026-06-03,'=1+1,,2.00",
      '',
    ]);
    // As spreadsheets expect it in Finnish, German and many other languages.
    assert.deepEqual(format.toCsv(history, ',').split('\r\n').slice(0, 4), [
      'Date;Event;Hours run;Engine total',
      '2026-06-01;Running;1,00;',
      '2026-06-01;"Oil, ""filter""";;2,00',
      '2026-06-02;Running;1,50;',
    ]);
  });

  it('puts the most urgent service first', function () {
    const order = [
      { id: 'a', state: 'ok', progress: 0.2 },
      { id: 'b', state: 'due', progress: 1.1 },
      { id: 'e', state: 'due', progress: 1.6 },
      { id: 'c', state: 'ok', progress: 0.8 },
      { id: 'd', state: 'soon', progress: 0.95 },
    ].sort(format.byUrgency);
    assert.equal(order.map((s) => s.id).join(''), 'ebdca');
  });

  it('reads optional intervals', function () {
    assert.equal(format.parseInterval(' '), null);
    assert.equal(format.parseInterval('12,5'), 12.5);
    ['0', '-5', 'x', '1 2'].forEach((text) =>
      assert.ok(Number.isNaN(format.parseInterval(text)), text),
    );
  });

  it('reads hours the way people type them', function () {
    const { parseHours } = format;
    assert.equal(parseHours('4213.5'), 15168600);
    assert.equal(parseHours('4213,5'), 15168600);
    assert.equal(parseHours(' 4 213,5 '), 15168600);
    assert.equal(parseHours('4213:30'), 15168600);
    assert.equal(parseHours('0'), 0);
    ['', '-1', 'abc', '1:75', '1.2.3', '1e5', '4,213.5'].forEach((text) =>
      assert.equal(parseHours(text), null, text),
    );
  });

  it('reads when a job was last done, also below zero', function () {
    const { parseDoneHours } = format;
    assert.equal(parseDoneHours('4213,5'), 15168600);
    assert.equal(parseDoneHours(' -1.5 '), -5400);
    assert.equal(parseDoneHours('-1:30'), -5400);
    ['', '-', '--1', 'abc'].forEach((text) =>
      assert.equal(parseDoneHours(text), null, text),
    );
  });
});
