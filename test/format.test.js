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
});
