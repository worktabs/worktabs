const assert = require('node:assert/strict');
const test = require('node:test');
const { dayOf, monthStart } = require('../src/local-date');

function inZone(t, zone) {
  const before = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
}

// The UTC time of a local midnight, and the day on each side of it.
for (const [zone, midnight, before, after] of [
  ['Asia/Tokyo', '2026-12-31T15:00:00Z', '2026-12-31', '2027-01-01'],
  ['Asia/Tokyo', '2028-02-28T15:00:00Z', '2028-02-28', '2028-02-29'],
  ['America/New_York', '2026-03-08T05:00:00Z', '2026-03-07', '2026-03-08'],
  ['America/New_York', '2026-03-09T04:00:00Z', '2026-03-08', '2026-03-09'],
  ['America/New_York', '2026-11-02T05:00:00Z', '2026-11-01', '2026-11-02'],
  ['Asia/Kathmandu', '2026-12-31T18:15:00Z', '2026-12-31', '2027-01-01'],
]) {
  test(`a day begins at local midnight: ${after} in ${zone}`, (t) => {
    inZone(t, zone);
    const time = Date.parse(midnight);
    assert.equal(dayOf(time - 1), before);
    assert.equal(dayOf(time), after);
  });
}

for (const [zone, now, monthsBack, expected] of [
  ['Asia/Tokyo', '2026-12-31T14:59:59Z', 12, '2025-11-30T15:00:00Z'],
  ['Asia/Tokyo', '2026-12-31T15:00:00Z', 12, '2025-12-31T15:00:00Z'],
  // The 31st has no counterpart in February, and the month start does not need one.
  ['Asia/Tokyo', '2028-03-31T03:00:00Z', 1, '2028-01-31T15:00:00Z'],
  ['America/New_York', '2026-07-15T16:00:00Z', 6, '2026-01-01T05:00:00Z'],
  ['America/New_York', '2026-12-15T17:00:00Z', 5, '2026-07-01T04:00:00Z'],
  ['America/New_York', '2026-12-15T17:00:00Z', 0, '2026-12-01T05:00:00Z'],
]) {
  test(`a month begins at midnight on its first day: ${monthsBack} back from ${now} in ${zone}`, (t) => {
    inZone(t, zone);
    assert.equal(new Date(monthStart(Date.parse(now), monthsBack)).toISOString(), expected.replace('Z', '.000Z'));
  });
}
