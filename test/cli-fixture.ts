import assert from 'node:assert/strict'
import { fstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, mock, type TestContext } from 'node:test'
import { promisify } from 'node:util'

export const project = { id: 7, name: 'Project "A"', organization_name: 'Example' }
export const otherProject = { id: 8, name: 'Project B', organization_name: 'Example' }
export const now = new Date(2026, 0, 12, 12).getTime()
export const day = new Date(2026, 0, 12).getTime()
export const expiry = 6 * 60 * 60 * 1000
export const reachedMessage = `Session limit reached for “${project.name}”.`

export function session(overrides: Partial<{
  id: string
  project: typeof project
  limit: number
  worked: number
  lastMonitoredAt: number
  last: { day: number; total: number }
  finished: boolean
}> = {}) {
  return { id: 'saved-session', project, limit: 60, worked: 0, lastMonitoredAt: now, ...overrides }
}

export function status(total: string, tracking = true, id = project.id) {
  return { tracking, active_project: { id, tracked_today: total } }
}

type Command = 'projects' | 'status' | 'stop' | 'notify'
type Reply = [command: Command, value?: unknown]
type Choice = { name: string; value: unknown }
type Selection = { message: string; choices: Choice[] }
type Input = { message: string; validate: (value: string) => true | string }
export type Options = {
  args?: string[]
  replies?: Reply[]
  ticks?: Array<(() => void) | 'end'>
  stdinTTY?: boolean
  stdoutTTY?: boolean
  lockResult?: { status?: number | null; error?: Error }
  select?: (prompt: Selection) => unknown
  input?: (prompt: Input) => string
}

const hubstaffPath = '/Applications/Hubstaff.app/Contents/MacOS/HubstaffCLI'
const home = mkdtempSync(join(tmpdir(), 'hubstaff-limiter-test-'))
const dataDir = join(home, 'Library', 'Application Support', 'hubstaff-limiter')
const sessionsPath = join(dataDir, 'sessions.json')
const settingsPath = join(dataDir, 'last-session-settings.json')
let current: { options: Options; replies: Reply[]; lockDescriptors: number[] } | undefined
after(() => rmSync(home, { recursive: true, force: true }))

const execFile = Object.assign(() => assert.fail('Expected the promisified command'), {
  async [promisify.custom](path: string, args: string[], settings: { timeout: number }) {
    assert.ok(current)
    assert.deepEqual(settings, { timeout: 10_000 })
    const [expected, reply] = current.replies.shift() ?? []
    if (expected === 'notify') {
      assert.equal(path, '/usr/bin/osascript')
      assert.deepEqual(args, [
        '-e', 'on run argv\n  display notification (item 1 of argv) with title "Hubstaff"\nend run',
        reachedMessage,
      ])
    } else {
      assert.equal(path, hubstaffPath)
      assert.deepEqual(args, [expected], 'Unexpected HubstaffCLI command')
    }
    const value = typeof reply === 'function' ? reply() : reply
    if (value instanceof Error) throw value
    return { stdout: typeof value === 'string' ? value : JSON.stringify(value) }
  },
})

mock.module('node:child_process', {
  namedExports: {
    execFile,
    spawnSync(path: string, args: string[], { stdio }: { stdio: [string, string, string, number] }) {
      assert.ok(current)
      assert.equal(path, '/usr/bin/lockf')
      assert.deepEqual(args, ['-t', '15', '3'])
      assert.deepEqual(stdio.slice(0, 3), ['ignore', 'ignore', 'pipe'])
      assert.ok(fstatSync(stdio[3]).isFile())
      current.lockDescriptors.push(stdio[3])
      return current.options.lockResult ?? { status: 0 }
    },
  },
})
mock.module('node:os', { namedExports: { homedir: () => home } })
mock.module('@inquirer/prompts', {
  namedExports: {
    select(prompt: Selection) {
      assert.ok(current?.options.select, 'Unexpected selection prompt')
      return current.options.select(prompt)
    },
    input(prompt: Input) {
      assert.ok(current?.options.input, 'Unexpected duration prompt')
      return current.options.input(prompt)
    },
  },
})
mock.module('node:timers/promises', {
  namedExports: {
    async *setInterval(delay: number) {
      assert.ok(current)
      assert.equal(delay, 1_000)
      for (const tick of current.options.ticks ?? []) {
        if (tick === 'end') return
        tick()
        yield
      }
      assert.fail('Unexpected monitoring poll')
    },
  },
})

const { runCli } = await import('../limiter.ts')

function fakeTTY(t: TestContext, stream: NodeJS.ReadStream | NodeJS.WriteStream, isTTY: boolean) {
  const previous = Object.getOwnPropertyDescriptor(stream, 'isTTY')
  Object.defineProperty(stream, 'isTTY', { value: isTTY, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(stream, 'isTTY', previous)
    else Reflect.deleteProperty(stream, 'isTTY')
  })
}

export function cliFixture(t: TestContext, options: Options = {}) {
  assert.equal(current, undefined, 'CLI tests must run serially within each file')
  const replies = [...(options.replies ?? [])]
  const lockDescriptors: number[] = []
  current = { options, replies, lockDescriptors }
  const previousArgv = process.argv
  const previousExitCode = process.exitCode
  process.argv = [...previousArgv.slice(0, 2), ...(options.args ?? [])]
  process.exitCode = undefined
  t.after(() => {
    current = undefined
    process.argv = previousArgv
    process.exitCode = previousExitCode
    rmSync(dataDir, { recursive: true, force: true })
    assert.deepEqual(replies, [], 'All expected external commands ran')
  })
  fakeTTY(t, process.stdin, options.stdinTTY ?? true)
  fakeTTY(t, process.stdout, options.stdoutTTY ?? true)
  t.mock.timers.enable({ apis: ['Date'], now })

  const log = t.mock.method(console, 'log', () => {})
  const error = t.mock.fn<(message: string) => void>()
  const originalError = console.error
  t.mock.method(console, 'error', (message: string) => {
    if (message.startsWith('\n')) error(message)
    else originalError(message)
  })
  const progress: string[] = []
  const write = process.stdout.write.bind(process.stdout)
  t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array, ...args: unknown[]) => {
    if (typeof chunk === 'string' && chunk.startsWith('\r\x1b[2K')) {
      progress.push(chunk.slice(5))
      return true
    }
    return Reflect.apply(write, process.stdout, [chunk, ...args])
  })

  return {
    dataDir,
    sessionsPath,
    settingsPath,
    log,
    error,
    progress,
    lockDescriptors,
    setTime: (value: number) => t.mock.timers.setTime(value),
    seed(sessions: Record<number, ReturnType<typeof session>>) {
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(sessionsPath, JSON.stringify(sessions))
    },
    read() {
      return JSON.parse(readFileSync(sessionsPath, 'utf8'))
    },
    async run(exitCode?: number, launch: () => Promise<unknown> = runCli) {
      await launch()
      assert.equal(process.exitCode, exitCode, String(error.mock.calls.at(-1)?.arguments[0] ?? ''))
    },
  }
}
