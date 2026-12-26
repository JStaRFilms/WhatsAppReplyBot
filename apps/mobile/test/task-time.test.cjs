const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./render-harness.cjs');
const { parseTaskTime, taskTimeFields, formatTaskTime } = load('lib/task-time.ts');

const originalZone = process.env.TZ;
test.afterEach(() => {
  if (originalZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalZone;
});

function roundTrip(date, time, dueAt, offset) {
  assert.deepEqual({ ...parseTaskTime(date, time) }, { kind: 'valid', dueAt });
  assert.deepEqual({ ...taskTimeFields(dueAt) }, { date, time });
  assert.equal(formatTaskTime(dueAt), `${date} ${time} UTC${offset}`);
}

test('UTC midnight and leap day round trip at minute precision', () => {
  process.env.TZ = 'UTC';
  roundTrip('1970-01-01', '00:00', 0, '+00:00');
  roundTrip('2024-02-29', '23:59', Date.UTC(2024, 1, 29, 23, 59), '+00:00');
});

test('local dates must resolve inside the task API UTC range', () => {
  process.env.TZ = 'Africa/Lagos';
  assert.equal(parseTaskTime('1970-01-01', '00:00').kind, 'invalid');
  process.env.TZ = 'America/Los_Angeles';
  assert.equal(parseTaskTime('9999-12-31', '23:59').kind, 'invalid');
});

test('rejects malformed or normalized fields', () => {
  process.env.TZ = 'UTC';
  for (const date of ['2025-02-29', '2024-04-31', '2024-13-01', '2024-1-01', ' 2024-01-01']) {
    assert.equal(parseTaskTime(date, '12:00').kind, 'invalid', date);
  }
  for (const time of ['24:00', '12:60', '9:00', '12:00:00', '12:00Z', '']) {
    assert.equal(parseTaskTime('2024-01-01', time).kind, 'invalid', time);
  }
});

test('New York skips an hour in spring and repeats one in fall', () => {
  process.env.TZ = 'America/New_York';
  assert.equal(parseTaskTime('2025-03-09', '02:30').kind, 'invalid');
  roundTrip('2025-03-09', '03:00', Date.UTC(2025, 2, 9, 7), '-04:00');
  assert.equal(parseTaskTime('2025-11-02', '01:30').kind, 'ambiguous');
  roundTrip('2025-11-02', '02:00', Date.UTC(2025, 10, 2, 7), '-05:00');
});

test('Lord Howe rejects only the skipped and repeated half hours', () => {
  process.env.TZ = 'Australia/Lord_Howe';
  roundTrip('2025-04-06', '01:29', Date.UTC(2025, 3, 5, 14, 29), '+11:00');
  assert.equal(parseTaskTime('2025-04-06', '01:30').kind, 'ambiguous');
  roundTrip('2025-04-06', '02:00', Date.UTC(2025, 3, 5, 15, 30), '+10:30');
  assert.equal(parseTaskTime('2025-10-05', '02:29').kind, 'invalid');
  roundTrip('2025-10-05', '02:30', Date.UTC(2025, 9, 4, 15, 30), '+11:00');
});

test('the same instant follows the current device zone across a year boundary', () => {
  const dueAt = Date.UTC(2026, 0, 1);
  process.env.TZ = 'America/Los_Angeles';
  roundTrip('2025-12-31', '16:00', dueAt, '-08:00');
  process.env.TZ = 'Asia/Kathmandu';
  roundTrip('2026-01-01', '05:45', dueAt, '+05:45');
});
