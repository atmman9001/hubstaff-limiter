import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { cliFixture, day, expiry, now, otherProject, project, reachedMessage, session, status, type Options } from './cli-fixture.ts'

function monitor(t: TestContext, saved: ReturnType<typeof session>, options: Options) {
  const cli = cliFixture(t, { args: ['--resume'], select: ({ choices }) => choices[0].value, ...options })
  cli.seed({ [project.id]: saved })
  return cli
}

test('counts work before and after a pause and ignores another project', async (t) => {
  const saved = session({ limit: 10 })
  const nextTick = () => cli.setTime(Date.now() + 5000)
  const cli = monitor(t, saved, {
    replies: [
      ['status', status('1:00:00')], ['status', status('1:00:03', false)],
      ['status', { tracking: false }], ['status', { tracking: false, active_project: null }],
      ['status', status('unavailable', true, otherProject.id)],
      ['status', status('1:00:03', false)], ['status', status('1:00:10', false)], ['notify'],
    ],
    ticks: [nextTick, nextTick, nextTick, nextTick, nextTick, nextTick],
  })

  await cli.run()

  assert.deepEqual(cli.progress, [
    `${project.name} | 0:00:00 / 0:00:10 | Remaining 0:00:10`,
    `${project.name} | 0:00:03 / 0:00:10 | Remaining 0:00:07`,
    ...Array(3).fill(`${project.name} | 0:00:03 / 0:00:10 | Waiting for the project in Hubstaff`),
    `${project.name} | 0:00:03 / 0:00:10 | Remaining 0:00:07`,
    `${project.name} | 0:00:10 / 0:00:10 | Remaining 0:00:00`,
  ])
  assert.deepEqual(cli.read()[project.id], {
    ...saved, worked: 10, last: { day, total: 3610 }, lastMonitoredAt: now + 30_000, finished: true,
  })
})

test('applies a lower daily total and keeps accumulated work at or above zero', async (t) => {
  const saved = session({ worked: 2, limit: 3, last: { day, total: 20 } })
  const cli = monitor(t, saved, {
    replies: [['status', status('0:00:10')], ['status', status('0:00:13', false)], ['notify']],
    ticks: [() => {
      assert.equal(cli.read()[project.id].worked, 0)
      assert.deepEqual(cli.read()[project.id].last, { day, total: 10 })
    }],
  })
  await cli.run()
  assert.equal(cli.read()[project.id].worked, 3)
})

test('adds the next day’s total after midnight and waits for the selected project', async (t) => {
  const midnight = new Date(2026, 0, 13).getTime()
  const saved = session({ limit: 10, worked: 7, last: { day, total: 1200 }, lastMonitoredAt: midnight - 10_000 })
  const cli = monitor(t, saved, {
    replies: [['status', status('0:20:01')], ['status', status('0:00:02', true, otherProject.id)],
      ['status', status('0:00:02', false)], ['notify']],
    ticks: [() => cli.setTime(midnight + 1000), () => {
      assert.deepEqual(cli.read()[project.id].last, { day, total: 1201 })
      cli.setTime(midnight + 6000)
    }],
  })
  cli.setTime(midnight - 4000)

  await cli.run()

  assert.deepEqual(cli.read()[project.id], {
    ...saved, worked: 10, last: { day: midnight, total: 2 }, lastMonitoredAt: midnight + 6000, finished: true,
  })
})

test('ignores a status sample that arrives across midnight', async (t) => {
  const midnight = new Date(2026, 0, 13).getTime()
  const beforeMidnight = midnight - 1000
  const saved = session({ worked: 55, last: { day, total: 1200 }, lastMonitoredAt: beforeMidnight })
  const cli = monitor(t, saved, {
    replies: [['status', () => {
      cli.setTime(midnight + 1000)
      return status('0:20:40')
    }], ['status', status('0:00:05', false)], ['notify']],
    ticks: [() => {
      assert.deepEqual(cli.read()[project.id], saved)
      cli.setTime(midnight + 6000)
    }],
  })
  cli.setTime(beforeMidnight)

  await cli.run()

  assert.match(cli.progress[0], /Waiting for the project/)
  assert.equal(cli.read()[project.id].worked, 60)
  assert.deepEqual(cli.read()[project.id].last, { day: midnight, total: 5 })
})

test('establishes a fresh baseline if the local date moves backward', async (t) => {
  const tomorrow = new Date(2026, 0, 13).getTime()
  const saved = session({ worked: 58, last: { day: tomorrow, total: 15 } })
  const cli = monitor(t, saved, {
    replies: [['status', status('4:00:00', false)], ['status', status('4:00:02', false)], ['notify']],
    ticks: [() => {
      assert.equal(cli.read()[project.id].worked, 58)
      assert.deepEqual(cli.read()[project.id].last, { day, total: 4 * 3600 })
    }],
  })
  await cli.run()
  assert.equal(cli.read()[project.id].worked, 60)
})

test('a waiting monitor refreshes expiry and ends after six hours without a poll', async (t) => {
  const saved = session({ last: { day, total: 12 } })
  const cli = monitor(t, saved, {
    replies: [['status', { tracking: false }], ['status', { tracking: false }]],
    ticks: [() => cli.setTime(now + expiry), () => {
      assert.deepEqual(cli.read()[project.id], { ...saved, lastMonitoredAt: now + expiry })
      cli.setTime(now + 2 * expiry + 1)
    }],
  })
  await cli.run()
  assert.deepEqual(cli.read(), {})
  assert.deepEqual(cli.log.mock.calls[0].arguments, ['\nSession removed. Monitoring ended.'])
})

test('discards a status response that takes over six hours', async (t) => {
  const saved = session({ worked: 59, last: { day, total: 29 } })
  const cli = monitor(t, saved, {
    replies: [['status', () => {
      cli.setTime(now + expiry + 1)
      return status('0:00:30')
    }]],
    ticks: [() => assert.deepEqual(cli.read()[project.id], saved)],
  })
  await cli.run()
  assert.deepEqual(cli.read(), {})
  assert.deepEqual(cli.log.mock.calls[0].arguments, ['\nSession removed. Monitoring ended.'])
})

test('accepts a status response at the six-hour boundary', async (t) => {
  const saved = session({ worked: 59, last: { day, total: 29 } })
  const cli = monitor(t, saved, {
    replies: [['status', () => {
      cli.setTime(now + expiry)
      return status('0:00:30', false)
    }], ['notify']],
  })
  await cli.run()
  assert.deepEqual(cli.read()[project.id], { ...saved, worked: 60, last: { day, total: 30 }, finished: true })
})

test('exits cleanly if the polling iterator closes while the session is open', async (t) => {
  const saved = session({ last: { day, total: 29 } })
  const cli = monitor(t, saved, {
    replies: [['status', status('0:00:30')], ['status', status('0:00:32')]],
    ticks: [() => cli.setTime(now + 5000), 'end'],
  })
  await cli.run()
  assert.deepEqual(cli.read()[project.id], {
    ...saved, worked: 3, last: { day, total: 32 }, lastMonitoredAt: now + 5000,
  })
  assert.equal(cli.log.mock.callCount(), 0)
})

test('stops at the exact limit, verifies the timer and sends one notification', async (t) => {
  const saved = session({ worked: 59, last: { day, total: 29 } })
  const cli = monitor(t, saved, {
    replies: [['status', status('0:00:30')], ['status', status('0:00:31')], ['stop'],
      ['status', status('0:00:32', false)], ['notify', () => {
        assert.equal(cli.read()[project.id].finished, true)
      }]],
  })
  await cli.run()
  assert.equal(cli.read()[project.id].worked, 62)
  assert.deepEqual(cli.log.mock.calls.map(({ arguments: args }) => args), [[`\n${reachedMessage}`]])
})

for (const [name, secondStatus] of [
  ['the active project changes', status('0:00:40', true, otherProject.id)],
  ['the active project disappears', { tracking: false, active_project: null }],
  ['a correction puts work under the limit', status('0:00:29')],
] as const) {
  test(`keeps monitoring when ${name} during confirmation`, async (t) => {
    const saved = session({ worked: 59, last: { day, total: 29 } })
    const cli = monitor(t, saved, {
      replies: [['status', status('0:00:30')], ['status', secondStatus],
        ['status', status('0:00:31', false)], ['notify']],
      ticks: [() => {
        assert.equal(cli.read()[project.id].finished, undefined)
        assert.equal(cli.read()[project.id].worked, name.startsWith('a correction') ? 59 : 60)
      }],
    })
    await cli.run()
    assert.equal(cli.read()[project.id].worked, 61)
    assert.equal(cli.read()[project.id].finished, true)
  })
}

test('finishes without requesting stop when the timer pauses during confirmation', async (t) => {
  const saved = session({ worked: 59, last: { day, total: 29 } })
  const cli = monitor(t, saved, {
    replies: [['status', status('0:00:30')], ['status', status('0:00:30', false)], ['notify']],
  })
  await cli.run()
  assert.equal(cli.read()[project.id].finished, true)
})

test('accepts a different active project after a successful stop', async (t) => {
  const saved = session({ worked: 59, last: { day, total: 29 } })
  const cli = monitor(t, saved, {
    replies: [['status', status('0:00:30')], ['status', status('0:00:30')], ['stop'],
      ['status', status('0:12:00', true, otherProject.id)], ['notify']],
  })
  await cli.run()
  assert.equal(cli.read()[project.id].worked, 60)
  assert.equal(cli.read()[project.id].finished, true)
})

test('keeps a session open if Hubstaff reports that the timer is still running', async (t) => {
  const saved = session({ worked: 59, last: { day, total: 29 } })
  const cli = monitor(t, saved, {
    replies: [['status', status('0:00:30')], ['status', status('0:00:30')], ['stop'],
      ['status', status('0:00:32')]],
  })
  await cli.run(1)
  assert.match(String(cli.error.mock.calls[0].arguments[0]), /failed to stop the timer/)
  assert.equal(cli.read()[project.id].worked, 62)
  assert.equal(cli.read()[project.id].finished, undefined)
  assert.equal(cli.log.mock.callCount(), 0)
})

test('keeps a session open if the stop command fails', async (t) => {
  const saved = session({ worked: 59, last: { day, total: 29 } })
  const cli = monitor(t, saved, {
    replies: [['status', status('0:00:30')], ['status', status('0:00:30')], ['stop', new Error('stop failed')]],
  })
  await cli.run(1)
  assert.deepEqual(cli.error.mock.calls[0].arguments, ['\nstop failed'])
  assert.equal(cli.read()[project.id].worked, 60)
  assert.equal(cli.read()[project.id].finished, undefined)
})

test('keeps the completed session if sending the notification fails', async (t) => {
  const saved = session({ worked: 60 })
  const cli = monitor(t, saved, {
    replies: [['status', status('0:00:30', false)], ['notify', new Error('notification failed')]],
  })
  await cli.run(1)
  assert.deepEqual(cli.error.mock.calls[0].arguments, ['\nnotification failed'])
  assert.equal(cli.read()[project.id].finished, true)
})

for (const scenario of ['removed', 'replaced', 'finished'] as const) {
  test(`ends monitoring if the session is ${scenario} by another process`, async (t) => {
    const saved = session()
    const after = {
      removed: {},
      replaced: { [project.id]: session({ id: 'replacement' }) },
      finished: { [project.id]: session({ finished: true, worked: 60 }) },
    }[scenario]
    const cli = monitor(t, saved, {
      replies: [['status', status('0:00:30')]],
      ticks: [() => cli.seed(after)],
    })
    await cli.run()
    assert.deepEqual(cli.read(), after)
    assert.deepEqual(cli.log.mock.calls.map(({ arguments: args }) => args), scenario === 'finished'
      ? []
      : [['\nSession removed. Monitoring ended.']])
  })
}

const invalidReplies = [
  { name: 'missing tracking flag', value: {} },
  { name: 'string tracking flag', value: { tracking: 'true' } },
  { name: 'missing active project', value: { tracking: true } },
  { name: 'null active project', value: { tracking: true, active_project: null } },
  { name: 'string project ID', value: { tracking: true, active_project: { id: String(project.id) } } },
  { name: 'fractional project ID', value: status('0:00:30', true, 7.5) },
  { name: 'unsafe project ID', value: status('0:00:30', true, Number.MAX_SAFE_INTEGER + 1) },
]

for (const { name, value } of invalidReplies) {
  test(`rejects a timer status with ${name}`, async (t) => {
    const saved = session({ worked: 60 })
    const cli = monitor(t, saved, { replies: [['status', value]] })
    await cli.run(1)
    assert.deepEqual(cli.error.mock.calls[0].arguments, ['\nHubstaffCLI returned an incomplete timer status.'])
    assert.deepEqual(cli.read()[project.id], saved)
  })
}

for (const [name, reply, message] of [
  ['malformed status JSON', '{', /JSON/],
  ['missing daily time', { tracking: true, active_project: { id: project.id } }, /no daily tracked time/],
  ['invalid daily time', status('1:01:60'), /no daily tracked time/],
  ['status command failure', new Error('status failed'), /status failed/],
] as const) {
  test(`reports ${name} and preserves progress`, async (t) => {
    const saved = session({ worked: 60 })
    const cli = monitor(t, saved, { replies: [['status', reply]] })
    await cli.run(1)
    assert.match(String(cli.error.mock.calls[0].arguments[0]), message)
    assert.deepEqual(cli.read()[project.id], saved)
  })
}
