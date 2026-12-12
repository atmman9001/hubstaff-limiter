import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatTime, parseLimit, trackedToday } from '../time.ts'

test('parseLimit converts ordered duration components to seconds', () => {
  const durations = [
    ['45s', 45], ['90m', 5400], ['1h', 3600], ['2h30m15s', 9015],
    ['1h1s', 3601], ['1h1m', 3660], ['1m1s', 61], [' \t01h00m05s\n', 3605],
    ['1m90s', 150], ['0h0m0s', 0], ['', 0], ['   ', 0],
    [`${Number.MAX_SAFE_INTEGER}s`, Number.MAX_SAFE_INTEGER],
  ] as const
  for (const [text, seconds] of durations) assert.equal(parseLimit(text), seconds, JSON.stringify(text))
})

test('parseLimit rejects invalid formats and reports out-of-range totals', () => {
  for (const text of ['10', '-1s', '+1s', '1.5h', '1H', '2s1m', '1h2h', '1h 2m', 's', '0x1s', '1:30', '1s2']) {
    assert.ok(Number.isNaN(parseLimit(text)), text)
  }
  assert.equal(Number.isSafeInteger(parseLimit('9007199254740992s')), false)
  assert.equal(parseLimit(`${'9'.repeat(320)}h`), Infinity)
})

test('trackedToday parses daily totals and validates minutes and seconds', () => {
  assert.equal(trackedToday('0:00:00'), 0)
  assert.equal(trackedToday('00:00:09'), 9)
  assert.equal(trackedToday('23:59:59'), 86_399)
  assert.equal(trackedToday('100:02:03'), 360_123)

  for (const text of ['', '-1:00:00', '1:00', '1:0:00', '1:00:0', '1:60:00', '1:00:60', ' 1:00:00', '1:00:00.0']) {
    assert.throws(() => trackedToday(text), /no daily tracked time/, JSON.stringify(text))
  }
})

test('formatTime pads minutes and seconds and handles hour boundaries', () => {
  const times = [
    [0, '0:00:00'], [9, '0:00:09'], [59, '0:00:59'], [60, '0:01:00'],
    [3599, '0:59:59'], [3600, '1:00:00'], [86_400, '24:00:00'], [360_123, '100:02:03'],
  ] as const
  for (const [seconds, formatted] of times) assert.equal(formatTime(seconds), formatted)
})
