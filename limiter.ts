import { execFile, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setInterval } from 'node:timers/promises'
import { promisify } from 'node:util'
import { input, select } from '@inquirer/prompts'
import { formatTime, parseLimit, trackedToday } from './time.ts'

const run = promisify(execFile)
const hubstaffPath = '/Applications/Hubstaff.app/Contents/MacOS/HubstaffCLI'
const dataDir = join(homedir(), 'Library', 'Application Support', 'hubstaff-limiter')
const sessionsPath = join(dataDir, 'sessions.json')
const settingsPath = join(dataDir, 'last-session-settings.json')
const sessionExpiryMs = 6 * 60 * 60 * 1000

type Project = {
  id: number
  name: string
  organization_name: string
}

type ActiveProject = { id: number; tracked_today: string }
type Status = { active_project?: ActiveProject | null; tracking: boolean }
type Session = {
  id: string
  project: Project
  limit: number
  worked: number
  lastMonitoredAt: number
  last?: { day: number; total: number }
  finished?: boolean
}
type Sessions = Record<number, Session>
type SessionSettings = { projectId: number; limit: number }

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return fallback
    throw error
  }
}

function saveJson(path: string, data: unknown) {
  const temporaryPath = `${path}.tmp`
  writeFileSync(temporaryPath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  renameSync(temporaryPath, path)
}

function rememberSettings({ project, limit }: Session) {
  saveJson(settingsPath, { projectId: project.id, limit } satisfies SessionSettings)
}

function discardExpiredSessions(sessions: Sessions) {
  const cutoff = Date.now() - sessionExpiryMs
  let fileModifiedAt: number | undefined
  let latest: Session | undefined
  let changed = false
  for (const session of Object.values(sessions)) {
    if (session.lastMonitoredAt === undefined) {
      // Older records only have the shared file's last modification time.
      fileModifiedAt ??= statSync(sessionsPath).mtimeMs
      session.lastMonitoredAt = fileModifiedAt
      changed = true
    }
    if (!latest || session.lastMonitoredAt > latest.lastMonitoredAt) latest = session
    if (session.lastMonitoredAt < cutoff) {
      delete sessions[session.project.id]
      changed = true
    }
  }
  // Keep the last known settings when upgrading a store with no saved settings yet.
  if (latest && !existsSync(settingsPath)) rememberSettings(latest)
  if (changed) saveJson(sessionsPath, sessions)
}

async function withSessions<T>(action: (sessions: Sessions) => T | Promise<T>): Promise<T> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const lock = openSync(join(dataDir, 'sessions.lock'), 'a+', 0o600)
  try {
    // macOS lockf locks the inherited file descriptor until this process closes it.
    const result = spawnSync('/usr/bin/lockf', ['-t', '15', '3'], { stdio: ['ignore', 'ignore', 'pipe', lock] })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error('Could not open session storage. Try again.')
    const sessions = readJson<Sessions>(sessionsPath, {})
    discardExpiredSessions(sessions)
    return await action(sessions)
  } finally {
    closeSync(lock)
  }
}

async function hubstaff(command: 'projects' | 'status' | 'stop') {
  const { stdout } = await run(hubstaffPath, [command], { timeout: 10_000 })
  return stdout
}

async function getStatus(): Promise<Status> {
  const status: Status = JSON.parse(await hubstaff('status'))
  if (typeof status.tracking !== 'boolean' || (status.tracking && !Number.isSafeInteger(status.active_project?.id))) {
    throw new Error('HubstaffCLI returned an incomplete timer status.')
  }
  return status
}

function localDay() {
  return new Date().setHours(0, 0, 0, 0)
}

async function observe(session: Session, sessions: Sessions) {
  const checkedAt = Date.now()
  const day = localDay()
  const status = await getStatus()
  if (Date.now() - checkedAt > sessionExpiryMs) return

  const active = status.active_project
  const matches = day === localDay() && active?.id === session.project.id
  if (matches) {
    const total = trackedToday(active.tracked_today)
    const last = session.last
    if (last && day >= last.day) {
      const increase = day === last.day ? total - last.total : total
      session.worked = Math.max(0, session.worked + increase)
    }
    session.last = { day, total }
  }
  session.lastMonitoredAt = checkedAt
  saveJson(sessionsPath, sessions)
  return matches ? status : undefined
}

async function checkLimit(selected: Session) {
  const result = await withSessions(async (sessions) => {
    const project = selected.project
    const session = sessions[project.id]
    if (session?.id !== selected.id) return 'removed'
    if (session.finished) return 'finished'

    const status = await observe(session, sessions)
    const progress = `${formatTime(session.worked)} / ${formatTime(session.limit)}`
    if (!status) {
      process.stdout.write(`\r\x1b[2K${project.name} | ${progress} | Waiting for the project in Hubstaff`)
      return 'watching'
    }
    const remaining = Math.max(0, session.limit - session.worked)
    process.stdout.write(`\r\x1b[2K${project.name} | ${progress} | Remaining ${formatTime(remaining)}`)
    if (remaining > 0) return 'watching'

    if (status.tracking) {
      // HubstaffCLI stop applies to the active timer. Check the project just before calling it.
      const current = await observe(session, sessions)
      if (!current || session.worked < session.limit) return 'watching'
      if (current.tracking) {
        await hubstaff('stop')
        const afterStop = await observe(session, sessions)
        if (afterStop?.tracking) throw new Error('Hubstaff failed to stop the timer for the selected project.')
      }
    }

    session.finished = true
    saveJson(sessionsPath, sessions)
    return 'reached'
  })

  if (result === 'removed') console.log('\nSession removed. Monitoring ended.')
  if (result === 'reached') {
    const message = `Session limit reached for “${selected.project.name}”.`
    console.log(`\n${message}`)
    await run('/usr/bin/osascript', [
      '-e', 'on run argv\n  display notification (item 1 of argv) with title "Hubstaff"\nend run', message,
    ], { timeout: 10_000 })
  }
  return result !== 'watching'
}

function projectLabel(project: Project) {
  return `${project.name} (${project.organization_name})`
}

function sessionLabel(session: Session) {
  return `${projectLabel(session.project)} | ${formatTime(session.worked)} / ${formatTime(session.limit)}`
}

async function newSession() {
  const { projects }: { projects: Project[] } = JSON.parse(await hubstaff('projects'))
  if (!Array.isArray(projects) || projects.length === 0) throw new Error('No projects available in Hubstaff.')

  const settings = await withSessions((sessions) => {
    const previous = readJson<SessionSettings | undefined>(settingsPath, undefined)
    const existing = previous && sessions[previous.projectId]
    if (existing && !existing.finished) return
    return previous
  })
  const lastProject = projects.find(({ id }) => id === settings?.projectId)
  const choices: { name: string; value: { project: Project; limit?: number } }[] = projects.map((project) => ({
    name: projectLabel(project), value: { project },
  }))
  if (settings && lastProject) {
    choices.unshift({
      name: `Reuse last settings | ${projectLabel(lastProject)} | ${formatTime(settings.limit)}`,
      value: { project: lastProject, limit: settings.limit },
    })
  }

  const { project, limit: savedLimit } = await select({
    message: 'Select a Hubstaff project',
    choices,
  })
  const limit = savedLimit ?? parseLimit(await input({
    message: 'Session limit',
    validate(value) {
      const seconds = parseLimit(value)
      return (Number.isSafeInteger(seconds) && seconds > 0) || 'Enter a duration such as 45s, 90m, or 2h30m15s.'
    },
  }))

  return withSessions((sessions) => {
    const existing = sessions[project.id]
    if (existing && !existing.finished) {
      throw new Error('This project already has an open session. Select it from the session menu to continue or reset it.')
    }
    const session: Session = { id: randomUUID(), project, limit, worked: 0, lastMonitoredAt: Date.now() }
    rememberSettings(session)
    sessions[project.id] = session
    saveJson(sessionsPath, sessions)
    return session
  })
}

async function resetSession(session: Session) {
  await withSessions((sessions) => {
    if (sessions[session.project.id]?.id !== session.id) throw new Error('The session has changed. Run the command again.')
    delete sessions[session.project.id]
    saveJson(sessionsPath, sessions)
  })
  console.log(`Session for “${session.project.name}” cleared.`)
}

async function selectOrCreateSession() {
  for (;;) {
    const sessions = await withSessions((saved) => Object.values(saved).filter((session) => !session.finished))
    if (sessions.length === 0) return newSession()

    const session = await select<Session | 'new'>({
      message: 'Select a session',
      choices: [
        ...sessions.map((value) => ({ name: sessionLabel(value), value })),
        { name: 'New session', value: 'new' },
      ],
    })
    if (session === 'new') return newSession()

    const action = await select({
      message: sessionLabel(session),
      choices: [
        { name: 'Continue', value: 'continue' },
        { name: 'Reset', value: 'reset' },
        { name: 'Back', value: 'back' },
      ],
    })
    if (action === 'continue') return session
    if (action === 'reset') {
      await resetSession(session)
      return
    }
  }
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run hubstaff-limiter in an interactive terminal.')
  if (process.argv.length > 2) throw new Error('Usage: hubstaff-limiter')

  const session = await selectOrCreateSession()
  if (!session) return

  if (await checkLimit(session)) return
  for await (const _ of setInterval(5_000)) {
    if (await checkLimit(session)) return
  }
}

export async function runCli() {
  try {
    await main()
  } catch (error) {
    if (error instanceof Error && error.name === 'ExitPromptError') {
      process.exitCode = 130
    } else {
      console.error(`\n${error instanceof Error ? error.message : error}`)
      process.exitCode = 1
    }
  }
}
