import assert from 'node:assert/strict'
import { existsSync, fstatSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { cliFixture, expiry, now, otherProject, project, reachedMessage, session, status } from './cli-fixture.ts'

const selectFirst = ({ choices }: { choices: { value: unknown }[] }) => choices[0].value

for (const stream of ['stdin', 'stdout']) {
  test(`requires an interactive ${stream}`, async (t) => {
    const cli = cliFixture(t, { stdinTTY: stream !== 'stdin', stdoutTTY: stream !== 'stdout' })
    await cli.run(1, stream === 'stdin' ? () => import('../work.ts') : undefined)
    assert.deepEqual(cli.error.mock.calls[0].arguments, ['\nRun hubstaff-limiter in an interactive terminal.'])
    assert.equal(existsSync(cli.dataDir), false)
  })
}

for (const args of [['--unknown'], ['--resume', '--reset'], ['--reset', 'extra']]) {
  test(`rejects arguments ${args.join(' ')}`, async (t) => {
    const cli = cliFixture(t, { args })
    await cli.run(1)
    assert.deepEqual(cli.error.mock.calls[0].arguments, ['\nUsage: hubstaff-limiter [--resume | --reset]'])
    assert.equal(existsSync(cli.dataDir), false)
  })
}

test('creates a session and validates limits at the prompt', async (t) => {
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [project, otherProject] }], ['status', status('0:10:00', false)],
      ['status', status('0:10:01', false)], ['notify']],
    ticks: [() => cli.setTime(now + 5000)],
    select({ message, choices }) {
      assert.equal(message, 'Select a Hubstaff project')
      assert.deepEqual(choices, [
        { name: `${project.name} (Example)`, value: project },
        { name: `${otherProject.name} (Example)`, value: otherProject },
      ])
      return choices[0].value
    },
    input({ message, validate }) {
      assert.equal(message, 'Session limit')
      for (const value of ['', ' ', '0s', '1.5h', '-1s', '9007199254740992s']) {
        assert.equal(validate(value), 'Enter a duration such as 45s, 90m, or 2h30m15s.', value)
      }
      assert.equal(validate('9007199254740991s'), true)
      assert.equal(validate(' 1s '), true)
      return ' 1s '
    },
  })

  await cli.run()

  const saved = cli.read()[project.id]
  assert.match(saved.id, /^[a-f0-9-]{36}$/)
  assert.deepEqual(saved.project, project)
  assert.equal(saved.limit, 1)
  assert.equal(saved.worked, 1)
  assert.equal(saved.finished, true)
  assert.deepEqual(cli.progress, [
    `${project.name} | 0:00:00 / 0:00:01 | Remaining 0:00:01`,
    `${project.name} | 0:00:01 / 0:00:01 | Remaining 0:00:00`,
  ])
  assert.deepEqual(cli.log.mock.calls[0].arguments, [`\n${reachedMessage}`])
  assert.equal(existsSync(`${cli.sessionsPath}.tmp`), false)
  assert.equal(statSync(cli.sessionsPath).mode & 0o777, 0o600)
  assert.equal(statSync(cli.dataDir).mode & 0o777, 0o700)
  assert.ok(readFileSync(cli.sessionsPath, 'utf8').endsWith('\n'))
})

for (const response of [{}, { projects: [] }, { projects: null }, { projects: { 7: project } }]) {
  test(`rejects unavailable projects ${JSON.stringify(response)}`, async (t) => {
    const cli = cliFixture(t, { replies: [['projects', response]] })
    await cli.run(1)
    assert.deepEqual(cli.error.mock.calls[0].arguments, ['\nNo projects available in Hubstaff.'])
    assert.equal(existsSync(cli.sessionsPath), false)
  })
}

test('reports malformed project JSON', async (t) => {
  const cli = cliFixture(t, { replies: [['projects', '{']] })
  await cli.run(1)
  assert.match(String(cli.error.mock.calls[0].arguments[0]), /JSON/)
  assert.equal(existsSync(cli.sessionsPath), false)
})

test('refuses duplicate sessions created while the prompts are open', async (t) => {
  const existing = session({ worked: 20 })
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [project] }]],
    select: selectFirst,
    input() {
      cli.seed({ [project.id]: existing })
      return '2m'
    },
  })
  await cli.run(1)
  assert.match(String(cli.error.mock.calls[0].arguments[0]), /already has an open session/)
  assert.deepEqual(cli.read(), { [project.id]: existing })
})

test('replaces a finished session while preserving other projects', async (t) => {
  const old = session({ worked: 60, finished: true })
  const other = session({ id: 'other', project: otherProject, worked: 20 })
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [project] }], ['status', status('0:01:00', false)],
      ['status', status('0:01:02', false)], ['notify']],
    ticks: [() => {}],
    select: selectFirst,
    input: () => '2s',
  })
  cli.seed({ [project.id]: old, [otherProject.id]: other })

  await cli.run()

  const saved = cli.read()
  assert.notEqual(saved[project.id].id, old.id)
  assert.equal(saved[project.id].limit, 2)
  assert.equal(saved[project.id].worked, 2)
  assert.deepEqual(saved[otherProject.id], other)
})

for (const mode of ['--resume', '--reset']) {
  test(`${mode} with no saved sessions skips prompting`, async (t) => {
    const cli = cliFixture(t, { args: [mode] })
    await cli.run()
    assert.deepEqual(cli.log.mock.calls[0].arguments, [mode === '--reset' ? 'No saved sessions.' : 'No sessions to resume.'])
    assert.equal(existsSync(cli.sessionsPath), false)
  })
}

test('resume skips finished sessions and keeps the stored baseline', async (t) => {
  const saved = session({ last: { day: new Date(now).setHours(0, 0, 0, 0), total: 25 }, worked: 55 })
  const finished = session({ id: 'finished', project: otherProject, finished: true })
  const cli = cliFixture(t, {
    args: ['--resume'],
    replies: [['status', status('0:00:30', false)], ['notify']],
    select({ message, choices }) {
      assert.equal(message, 'Select a session to resume')
      assert.deepEqual(choices, [{ name: `${project.name} (Example) | 0:00:55 / 0:01:00`, value: saved }])
      return choices[0].value
    },
  })
  cli.seed({ [project.id]: saved, [otherProject.id]: finished })
  await cli.run()
  assert.deepEqual(cli.read()[project.id], { ...saved, worked: 60, last: { day: saved.last!.day, total: 30 }, finished: true })
  assert.deepEqual(cli.read()[otherProject.id], finished)
})

test('reset includes finished sessions and removes only the selected one', async (t) => {
  const saved = session()
  const finished = session({ id: 'finished', project: otherProject, finished: true })
  const cli = cliFixture(t, {
    args: ['--reset'],
    select({ message, choices }) {
      assert.equal(message, 'Select a session to reset')
      assert.deepEqual(choices.map(({ value }) => value), [saved, finished])
      return choices[1].value
    },
  })
  cli.seed({ [project.id]: saved, [otherProject.id]: finished })

  await cli.run()

  assert.deepEqual(cli.read(), { [project.id]: saved })
  assert.deepEqual(cli.log.mock.calls[0].arguments, [`Session for “${otherProject.name}” cleared.`])
})

for (const changed of ['removed', 'replaced']) {
  test(`reset protects a session ${changed} during selection`, async (t) => {
    const before = { [project.id]: session() }
    const after = changed === 'removed' ? {} : { [project.id]: session({ id: 'replacement' }) }
    const cli = cliFixture(t, {
      args: ['--reset'],
      select({ choices }) {
        cli.seed(after)
        return choices[0].value
      },
    })
    cli.seed(before)
    await cli.run(1)
    assert.match(String(cli.error.mock.calls[0].arguments[0]), /session has changed/)
    assert.deepEqual(cli.read(), after)
  })
}

test('expires sessions older than six hours and keeps the exact boundary', async (t) => {
  const expired = session({ lastMonitoredAt: now - expiry - 1 })
  const boundary = session({ id: 'boundary', project: otherProject, lastMonitoredAt: now - expiry })
  const cli = cliFixture(t, {
    args: ['--resume'],
    select({ choices }) {
      assert.deepEqual(choices.map(({ value }) => value), [boundary])
      throw Object.assign(new Error('Canceled'), { name: 'ExitPromptError' })
    },
  })
  cli.seed({ [project.id]: expired, [otherProject.id]: boundary })
  await cli.run(130)
  assert.deepEqual(cli.read(), { [otherProject.id]: boundary })
  assert.equal(cli.error.mock.callCount(), 0)
})

for (const age of [expiry - 1000, expiry + 1000]) {
  test(`uses file mtime for old records aged ${age}ms`, async (t) => {
    const modifiedAt = now - age
    const older = session({ lastMonitoredAt: undefined })
    const olderFinished = session({ project: otherProject, lastMonitoredAt: undefined, finished: true })
    const cli = cliFixture(t, {
      args: ['--resume'],
      select({ choices }) {
        assert.deepEqual(choices.map(({ value }) => value), [{ ...older, lastMonitoredAt: modifiedAt }])
        throw Object.assign(new Error('Canceled'), { name: 'ExitPromptError' })
      },
    })
    cli.seed({ [project.id]: older, [otherProject.id]: olderFinished })
    utimesSync(cli.sessionsPath, modifiedAt / 1000, modifiedAt / 1000)

    await cli.run(age < expiry ? 130 : undefined)

    assert.deepEqual(cli.read(), age < expiry ? {
      [project.id]: { ...older, lastMonitoredAt: modifiedAt },
      [otherProject.id]: { ...olderFinished, lastMonitoredAt: modifiedAt },
    } : {})
  })
}

test('does not republish session storage if no records changed', async (t) => {
  const cli = cliFixture(t, { args: ['--resume'] })
  cli.seed({ [project.id]: session({ finished: true }) })
  const original = readFileSync(cli.sessionsPath, 'utf8')
  await cli.run()
  assert.deepEqual(cli.log.mock.calls[0].arguments, ['No sessions to resume.'])
  assert.equal(readFileSync(cli.sessionsPath, 'utf8'), original)
})

for (const lockResult of [{ error: new Error('lock execution failed') }, { status: 1 }, { status: null }]) {
  test(`releases the lock file after ${lockResult.error?.message ?? `lock status ${lockResult.status}`}`, async (t) => {
    const cli = cliFixture(t, { args: ['--resume'], lockResult })
    await cli.run(1)
    const message = lockResult.error?.message ?? 'Could not open session storage. Try again.'
    assert.deepEqual(cli.error.mock.calls[0].arguments, [`\n${message}`])
    assert.equal(cli.lockDescriptors.length, 1)
    assert.throws(() => fstatSync(cli.lockDescriptors[0]), { code: 'EBADF' })
    assert.equal(existsSync(cli.sessionsPath), false)
  })
}

test('reports damaged session JSON and leaves the original file in place', async (t) => {
  const cli = cliFixture(t, { args: ['--resume'] })
  cli.seed({})
  writeFileSync(cli.sessionsPath, '{')
  await cli.run(1)
  assert.match(String(cli.error.mock.calls[0].arguments[0]), /JSON/)
  assert.equal(readFileSync(cli.sessionsPath, 'utf8'), '{')
  assert.throws(() => fstatSync(cli.lockDescriptors[0]), { code: 'EBADF' })
})

test('failed session writes preserve the previous file and release the lock', async (t) => {
  const saved = { [project.id]: session() }
  const cli = cliFixture(t, { args: ['--reset'], select: selectFirst })
  cli.seed(saved)
  mkdirSync(`${cli.sessionsPath}.tmp`)
  await cli.run(1)
  assert.match(String(cli.error.mock.calls[0].arguments[0]), /EISDIR/)
  assert.deepEqual(cli.read(), saved)
  assert.throws(() => fstatSync(cli.lockDescriptors.at(-1)!), { code: 'EBADF' })
})

test('canceling the duration prompt leaves no session', async (t) => {
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [project] }]],
    select: selectFirst,
    input() { throw Object.assign(new Error('Canceled'), { name: 'ExitPromptError' }) },
  })
  await cli.run(130)
  assert.equal(cli.error.mock.callCount(), 0)
  assert.equal(existsSync(cli.sessionsPath), false)
})

test('reports a prompt that throws a string', async (t) => {
  const cli = cliFixture(t, {
    args: ['--resume'],
    select() { throw 'prompt failed' },
  })
  cli.seed({ [project.id]: session() })
  await cli.run(1)
  assert.deepEqual(cli.error.mock.calls[0].arguments, ['\nprompt failed'])
})
