#!/usr/bin/env node
import { execFile, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setInterval } from 'node:timers/promises'
import { promisify } from 'node:util'
import { input, select } from '@inquirer/prompts'

const run = promisify(execFile)
const hubstaffPath = '/Applications/Hubstaff.app/Contents/MacOS/HubstaffCLI'
const dataDir = join(homedir(), 'Library', 'Application Support', 'hubstaff-limiter')
const sessionsPath = join(dataDir, 'sessions.json')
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

function readSessions(): Sessions {
  try {
    return JSON.parse(readFileSync(sessionsPath, 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {}
    throw error
  }
}

function saveSessions(sessions: Sessions) {
  const temporaryPath = `${sessionsPath}.tmp`
  writeFileSync(temporaryPath, JSON.stringify(sessions, null, 2) + '\n', { mode: 0o600 })
  renameSync(temporaryPath, sessionsPath)
}

function discardExpiredSessions(sessions: Sessions) {
  const cutoff = Date.now() - sessionExpiryMs
  let fileModifiedAt: number | undefined
  let changed = false
  for (const session of Object.values(sessions)) {
    if (session.lastMonitoredAt === undefined) {
      // Older records only have the shared file's last modification time.
      fileModifiedAt ??= statSync(sessionsPath).mtimeMs
      session.lastMonitoredAt = fileModifiedAt
      changed = true
    }
    if (session.lastMonitoredAt < cutoff) {
      delete sessions[session.project.id]
      changed = true
    }
  }
  if (changed) saveSessions(sessions)
}

async function withSessions<T>(action: (sessions: Sessions) => T | Promise<T>): Promise<T> {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const lock = openSync(join(dataDir, 'sessions.lock'), 'a+', 0o600)
  try {
    // macOS lockf locks the inherited file descriptor until this process closes it.
    const result = spawnSync('/usr/bin/lockf', ['-t', '15', '3'], { stdio: ['ignore', 'ignore', 'pipe', lock] })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error('Could not open session storage. Try again.')
    const sessions = readSessions()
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

function parseLimit(value: string) {
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value.trim())
  if (!match) return NaN

  const [, hours = '0', minutes = '0', seconds = '0'] = match
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
}

function trackedToday(project: ActiveProject) {
  const match = /^(\d+):([0-5]\d):([0-5]\d)$/.exec(project.tracked_today)
  if (!match) throw new Error('HubstaffCLI returned no daily tracked time for the selected project.')
  const [, hours, minutes, seconds] = match
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)
}

function formatTime(seconds: number) {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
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
    const total = trackedToday(active)
    const last = session.last
    if (last && day >= last.day) {
      const increase = day === last.day ? total - last.total : total
      session.worked = Math.max(0, session.worked + increase)
    }
    session.last = { day, total }
  }
  session.lastMonitoredAt = checkedAt
  saveSessions(sessions)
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
    saveSessions(sessions)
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

async function newSession() {
  const { projects }: { projects: Project[] } = JSON.parse(await hubstaff('projects'))
  if (!Array.isArray(projects) || projects.length === 0) throw new Error('No projects available in Hubstaff.')

  const project = await select({
    message: 'Select a Hubstaff project',
    choices: projects.map((value) => ({ name: projectLabel(value), value })),
  })
  const limit = parseLimit(await input({
    message: 'Session limit',
    validate(value) {
      const seconds = parseLimit(value)
      return (Number.isSafeInteger(seconds) && seconds > 0) || 'Enter a duration such as 45s, 90m, or 2h30m15s.'
    },
  }))

  return withSessions((sessions) => {
    const existing = sessions[project.id]
    if (existing && !existing.finished) {
      throw new Error('This project already has an open session. Use --resume to continue it or --reset to clear it.')
    }
    const session: Session = { id: randomUUID(), project, limit, worked: 0, lastMonitoredAt: Date.now() }
    sessions[project.id] = session
    saveSessions(sessions)
    return session
  })
}

async function selectSession(savedSessions: Session[], reset: boolean) {
  const sessions = savedSessions.filter((session) => reset || !session.finished)
  if (sessions.length === 0) {
    console.log(reset ? 'No saved sessions.' : 'No sessions to resume.')
    return
  }
  return select({
    message: reset ? 'Select a session to reset' : 'Select a session to resume',
    choices: sessions.map((value) => ({
      name: `${projectLabel(value.project)} | ${formatTime(value.worked)} / ${formatTime(value.limit)}`,
      value,
    })),
  })
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run hubstaff-limiter in an interactive terminal.')
  const [mode, ...extra] = process.argv.slice(2)
  if (extra.length || (mode && mode !== '--resume' && mode !== '--reset')) {
    throw new Error('Usage: hubstaff-limiter [--resume | --reset]')
  }

  const savedSessions = await withSessions((sessions) => Object.values(sessions))
  const session = mode ? await selectSession(savedSessions, mode === '--reset') : await newSession()
  if (!session) return
  if (mode === '--reset') {
    await withSessions((sessions) => {
      if (sessions[session.project.id]?.id !== session.id) throw new Error('The session has changed. Run the command again.')
      delete sessions[session.project.id]
      saveSessions(sessions)
    })
    console.log(`Session for “${session.project.name}” cleared.`)
    return
  }

  if (await checkLimit(session)) return
  for await (const _ of setInterval(5_000)) {
    if (await checkLimit(session)) return
  }
}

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
