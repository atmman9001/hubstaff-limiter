import assert from 'node:assert/strict'
import { existsSync, fstatSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { test } from 'node:test'
import { cliFixture, day, expiry, now, otherProject, project, reachedMessage, session, status } from './cli-fixture.ts'

const selectFirst = ({ choices }: { choices: { value: unknown }[] }) => choices[0].value

for (const stream of ['stdin', 'stdout']) {
  test(`requires an interactive ${stream}`, async (t) => {
    const cli = cliFixture(t, { stdinTTY: stream !== 'stdin', stdoutTTY: stream !== 'stdout' })
    await cli.run(1, stream === 'stdin' ? () => import('../work.ts') : undefined)
    assert.deepEqual(cli.error.mock.calls[0].arguments, ['\nRun hubstaff-limiter in an interactive terminal.'])
    assert.equal(existsSync(cli.dataDir), false)
  })
}

for (const arg of ['--unknown', '--resume', '--reset']) {
  test(`rejects the argument ${arg}`, async (t) => {
    const cli = cliFixture(t, { args: [arg] })
    await cli.run(1)
    assert.deepEqual(cli.error.mock.calls[0].arguments, ['\nUsage: hubstaff-limiter'])
    assert.equal(existsSync(cli.dataDir), false)
  })
}

test('validates the session limit and finishes a one-second session on the first poll', async (t) => {
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [project, otherProject] }], ['status', status('0:10:00', false)],
      ['status', status('0:10:01', false)], ['notify']],
    ticks: [() => cli.setTime(now + 1_000)],
    select({ message, choices }) {
      assert.equal(message, 'Select a Hubstaff project')
      assert.deepEqual(choices, [
        { name: `${project.name} (Example)`, value: { project } },
        { name: `${otherProject.name} (Example)`, value: { project: otherProject } },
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
  assert.equal(saved.lastMonitoredAt, now + 1_000)
  assert.equal(saved.finished, true)
  assert.deepEqual(cli.progress, [
    `${project.name} | 0:00:00 / 0:00:01 | Remaining 0:00:01`,
    `${project.name} | 0:00:01 / 0:00:01 | Remaining 0:00:00`,
  ])
  assert.deepEqual(cli.log.mock.calls[0].arguments, [`\n${reachedMessage}`])
  assert.equal(existsSync(`${cli.sessionsPath}.tmp`), false)
  assert.equal(statSync(cli.sessionsPath).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(cli.settingsPath, 'utf8')), { projectId: project.id, limit: 1 })
  assert.equal(statSync(cli.settingsPath).mode & 0o777, 0o600)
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

test('creates a new session from the menu and preserves other projects', async (t) => {
  const old = session({ worked: 60, finished: true })
  const other = session({ id: 'other', project: otherProject, worked: 20 })
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [project] }], ['status', status('0:01:00', false)],
      ['status', status('0:01:02', false)], ['notify']],
    ticks: [() => {}],
    select({ message, choices }) {
      if (message === 'Select a session') {
        assert.deepEqual(choices, [
          { name: `${otherProject.name} (Example) | 0:00:20 / 0:01:00`, value: other },
          { name: 'New session', value: 'new' },
        ])
        return choices[1].value
      }
      assert.equal(message, 'Select a Hubstaff project')
      assert.deepEqual(choices, [
        { name: `Reuse last settings | ${project.name} (Example) | 0:01:00`, value: { project, limit: 60 } },
        { name: `${project.name} (Example)`, value: { project } },
      ])
      return choices[1].value
    },
    input: () => '2s',
  })
  cli.seed({ [project.id]: old, [otherProject.id]: other })

  await cli.run()

  const saved = cli.read()
  assert.notEqual(saved[project.id].id, old.id)
  assert.equal(saved[project.id].limit, 2)
  assert.equal(saved[project.id].worked, 2)
  assert.deepEqual(saved[otherProject.id], other)
  assert.deepEqual(JSON.parse(readFileSync(cli.settingsPath, 'utf8')), { projectId: project.id, limit: 2 })
})

test('reuses the most recent settings after older sessions expire and starts at zero', async (t) => {
  const latest = session({ worked: 1, limit: 2, lastMonitoredAt: now - expiry - 1 })
  const older = session({ project: otherProject, lastMonitoredAt: now - expiry - 2 })
  const renamed = { ...project, name: 'Renamed project' }
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [renamed] }], ['status', status('0:10:00', false)]],
    ticks: ['end'],
    select({ message, choices }) {
      assert.equal(message, 'Select a Hubstaff project')
      assert.deepEqual(cli.read(), {}, 'Expired progress is removed before choosing the settings')
      assert.deepEqual(choices, [
        { name: `Reuse last settings | ${renamed.name} (Example) | 0:00:02`, value: { project: renamed, limit: 2 } },
        { name: `${renamed.name} (Example)`, value: { project: renamed } },
      ])
      return choices[0].value
    },
  })
  cli.seed({ [project.id]: latest, [otherProject.id]: older })

  await cli.run()

  const saved = cli.read()[project.id]
  assert.notEqual(saved.id, latest.id)
  assert.deepEqual(saved.project, renamed)
  assert.equal(saved.limit, 2)
  assert.equal(saved.worked, 0)
  assert.deepEqual(saved.last, { day, total: 600 })
  assert.deepEqual(JSON.parse(readFileSync(cli.settingsPath, 'utf8')), { projectId: project.id, limit: 2 })
})

test('reuses saved settings after their session is gone', async (t) => {
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [project] }], ['status', status('0:01:00', false)]],
    select: selectFirst,
    ticks: ['end'],
  })
  cli.seed({})
  writeFileSync(cli.settingsPath, JSON.stringify({ projectId: project.id, limit: 750 }))

  await cli.run()

  assert.equal(cli.read()[project.id].limit, 750)
  assert.equal(cli.read()[project.id].worked, 0)
})

test('hides the reuse option when the previous project is unavailable', async (t) => {
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [otherProject] }]],
    select({ choices }) {
      assert.deepEqual(choices, [{ name: `${otherProject.name} (Example)`, value: { project: otherProject } }])
      throw Object.assign(new Error('Canceled'), { name: 'ExitPromptError' })
    },
  })
  cli.seed({})
  writeFileSync(cli.settingsPath, JSON.stringify({ projectId: project.id, limit: 60 }))

  await cli.run(130)
  assert.deepEqual(cli.read(), {})
})

test('hides the reuse option when the previous project already has an open session', async (t) => {
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [project, otherProject] }]],
    select({ message, choices }) {
      if (message === 'Select a session') return choices.at(-1)?.value
      assert.equal(message, 'Select a Hubstaff project')
      assert.deepEqual(choices, [
        { name: `${project.name} (Example)`, value: { project } },
        { name: `${otherProject.name} (Example)`, value: { project: otherProject } },
      ])
      throw Object.assign(new Error('Canceled'), { name: 'ExitPromptError' })
    },
  })
  const open = session()
  cli.seed({ [project.id]: open })

  await cli.run(130)
  assert.deepEqual(cli.read(), { [project.id]: open })
})

test('continues the selected open session with its saved progress', async (t) => {
  const saved = session({ last: { day, total: 25 }, worked: 55 })
  const other = session({ id: 'other', project: otherProject, worked: 20 })
  const expired = session({
    id: 'expired', project: { ...project, id: 9 }, lastMonitoredAt: now - expiry - 1,
  })
  const finished = session({ id: 'finished', project: { ...project, id: 10 }, finished: true })
  const label = `${project.name} (Example) | 0:00:55 / 0:01:00`
  let promptCount = 0
  const cli = cliFixture(t, {
    replies: [['status', status('0:00:30', false)], ['notify']],
    select({ message, choices }) {
      promptCount += 1
      if (promptCount === 1) {
        assert.equal(message, 'Select a session')
        assert.deepEqual(choices, [
          { name: label, value: saved },
          { name: `${otherProject.name} (Example) | 0:00:20 / 0:01:00`, value: other },
          { name: 'New session', value: 'new' },
        ])
      } else {
        assert.equal(promptCount, 2)
        assert.equal(message, label)
        assert.deepEqual(choices, [
          { name: 'Continue', value: 'continue' },
          { name: 'Reset', value: 'reset' },
          { name: 'Back', value: 'back' },
        ])
      }
      return choices[0].value
    },
  })
  cli.seed({ [project.id]: saved, [otherProject.id]: other, [expired.project.id]: expired, [finished.project.id]: finished })

  await cli.run()

  assert.equal(promptCount, 2)
  assert.deepEqual(cli.read(), {
    [project.id]: { ...saved, worked: 60, last: { day, total: 30 }, finished: true },
    [otherProject.id]: other,
    [finished.project.id]: finished,
  })
})

test('resets only the session selected in the startup menu', async (t) => {
  const saved = session({ worked: 30, lastMonitoredAt: now - 1 })
  const other = session({ id: 'other', project: otherProject, worked: 20 })
  let promptCount = 0
  const cli = cliFixture(t, {
    select({ message, choices }) {
      promptCount += 1
      if (promptCount === 1) {
        assert.equal(message, 'Select a session')
        return choices[1].value
      }
      assert.equal(promptCount, 2)
      assert.equal(message, `${otherProject.name} (Example) | 0:00:20 / 0:01:00`)
      return choices[1].value
    },
  })
  cli.seed({ [project.id]: saved, [otherProject.id]: other })

  await cli.run()

  assert.equal(promptCount, 2)
  assert.deepEqual(cli.read(), { [project.id]: saved })
  assert.deepEqual(cli.log.mock.calls[0].arguments, [`Session for “${otherProject.name}” cleared.`])
  assert.deepEqual(JSON.parse(readFileSync(cli.settingsPath, 'utf8')), { projectId: otherProject.id, limit: 60 })
})

test('Back reloads the session menu without clearing or resuming a session', async (t) => {
  const saved = session({ worked: 10 })
  const updated = { ...saved, worked: 20 }
  let promptCount = 0
  const cli = cliFixture(t, {
    select({ message, choices }) {
      promptCount += 1
      if (promptCount === 1) {
        assert.equal(message, 'Select a session')
        assert.deepEqual(choices[0].value, saved)
        return choices[0].value
      }
      if (promptCount === 2) {
        assert.equal(message, `${project.name} (Example) | 0:00:10 / 0:01:00`)
        cli.seed({ [project.id]: updated })
        return choices[2].value
      }
      assert.equal(promptCount, 3)
      assert.equal(message, 'Select a session')
      assert.deepEqual(choices[0], { name: `${project.name} (Example) | 0:00:20 / 0:01:00`, value: updated })
      throw Object.assign(new Error('Canceled'), { name: 'ExitPromptError' })
    },
  })
  cli.seed({ [project.id]: saved })

  await cli.run(130)

  assert.equal(promptCount, 3)
  assert.deepEqual(cli.read(), { [project.id]: updated })
})

for (const changed of ['removed', 'replaced']) {
  test(`reset protects a session ${changed} during selection`, async (t) => {
    const before = { [project.id]: session() }
    const after = changed === 'removed' ? {} : { [project.id]: session({ id: 'replacement' }) }
    const cli = cliFixture(t, {
      select({ message, choices }) {
        if (message === 'Select a session') return choices[0].value
        cli.seed(after)
        return 'reset'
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
    select({ message, choices }) {
      assert.equal(message, 'Select a session')
      assert.deepEqual(choices.map(({ value }) => value), [boundary, 'new'])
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
    const expired = age > expiry
    const cli = cliFixture(t, {
      replies: expired ? [['projects', { projects: [project] }]] : [],
      select({ message, choices }) {
        assert.equal(message, expired ? 'Select a Hubstaff project' : 'Select a session')
        assert.deepEqual(choices.map(({ value }) => value), expired
          ? [{ project, limit: 60 }, { project }]
          : [{ ...older, lastMonitoredAt: modifiedAt }, 'new'])
        throw Object.assign(new Error('Canceled'), { name: 'ExitPromptError' })
      },
    })
    cli.seed({ [project.id]: older, [otherProject.id]: olderFinished })
    utimesSync(cli.sessionsPath, modifiedAt / 1000, modifiedAt / 1000)

    await cli.run(130)

    assert.deepEqual(cli.read(), expired ? {} : {
      [project.id]: { ...older, lastMonitoredAt: modifiedAt },
      [otherProject.id]: { ...olderFinished, lastMonitoredAt: modifiedAt },
    })
  })
}

test('opens project selection with only finished sessions and leaves the store intact', async (t) => {
  const cli = cliFixture(t, {
    replies: [['projects', { projects: [project] }]],
    select({ message }) {
      assert.equal(message, 'Select a Hubstaff project')
      throw Object.assign(new Error('Canceled'), { name: 'ExitPromptError' })
    },
  })
  cli.seed({ [project.id]: session({ finished: true }) })
  const original = readFileSync(cli.sessionsPath, 'utf8')
  await cli.run(130)
  assert.equal(readFileSync(cli.sessionsPath, 'utf8'), original)
})

for (const lockResult of [{ error: new Error('lock execution failed') }, { status: 1 }, { status: null }]) {
  test(`releases the lock file after ${lockResult.error?.message ?? `lock status ${lockResult.status}`}`, async (t) => {
    const cli = cliFixture(t, { lockResult })
    await cli.run(1)
    const message = lockResult.error?.message ?? 'Could not open session storage. Try again.'
    assert.deepEqual(cli.error.mock.calls[0].arguments, [`\n${message}`])
    assert.equal(cli.lockDescriptors.length, 1)
    assert.throws(() => fstatSync(cli.lockDescriptors[0]), { code: 'EBADF' })
    assert.equal(existsSync(cli.sessionsPath), false)
  })
}

test('reports damaged session JSON and leaves the original file in place', async (t) => {
  const cli = cliFixture(t)
  cli.seed({})
  writeFileSync(cli.sessionsPath, '{')
  await cli.run(1)
  assert.match(String(cli.error.mock.calls[0].arguments[0]), /JSON/)
  assert.equal(readFileSync(cli.sessionsPath, 'utf8'), '{')
  assert.throws(() => fstatSync(cli.lockDescriptors[0]), { code: 'EBADF' })
})

test('failed session writes preserve the previous file and release the lock', async (t) => {
  const saved = { [project.id]: session() }
  const cli = cliFixture(t, {
    select: ({ message, choices }) => message === 'Select a session' ? choices[0].value : 'reset',
  })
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
    select() { throw 'prompt failed' },
  })
  cli.seed({ [project.id]: session() })
  await cli.run(1)
  assert.deepEqual(cli.error.mock.calls[0].arguments, ['\nprompt failed'])
})
