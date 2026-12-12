# Repository Guidelines

## Project Structure

- `work.ts` starts the CLI. `limiter.ts` handles prompts, session storage, HubstaffCLI calls, and notifications. `time.ts` parses and formats durations. Automated tests live in `test/`.
- `package.json` defines the command and its Node.js requirements. `package-lock.json` pins dependencies.
- Session data lives in `~/Library/Application Support/hubstaff-limiter/sessions.json`. Keep personal session data and temporary test fixtures outside the repository.

## Local Development

Use macOS with Node.js 22.18 or later in the 22.x series, or Node.js 24 or later. Open the Hubstaff desktop app before checking live project data.

- `npm ci` installs the locked dependencies.
- `node --check work.ts` checks syntax. Node.js runs the TypeScript source directly.
- `npm link` installs the command on your PATH. Run `hubstaff-limiter` to create a session, `hubstaff-limiter --resume` to continue one, or `hubstaff-limiter --reset` to clear a selected session.

## Design Decisions

- Hubstaff reports a daily total in `tracked_today`. The first reading sets the baseline. On the same local day, count the change for the selected project. On a later day, add the new daily total. If the local date moves backward, set a fresh baseline. Skip time accounting when a status request crosses midnight.
- HubstaffCLI `stop` acts on the active timer. Just before stopping, confirm that the selected project is still active, tracking is on, and the session is at or above its limit. Check the timer status again after stopping.
- A session expires after more than six hours without monitoring. Waiting for the selected project still refreshes `lastMonitoredAt` on each successful check. For older records without this field, use the session file's modification time.

## Coding Style

Use two-space indentation, single quotes, and no trailing semicolons. Use camelCase for functions and variables and PascalCase for types. Keep durations in seconds and timestamps in milliseconds. Use the existing session lock and atomic file writes when changing saved state.

## Testing

Run `npm test` for the automated suite. Run `npm run test:coverage` to check line, branch, and function coverage.

Run `node --check work.ts` and exercise changed behavior in an interactive terminal. Use a temporary session store and mock HubstaffCLI responses to test pauses, midnight rollover, resuming, resetting, and the six-hour expiry. Include a project switch near the limit when changing stop logic.

Use only `projects` and `status` for live checks unless the user authorizes changing their real timer. Keep timer start and resume actions in the Hubstaff app.

## Commits and Pull Requests

Use a short, action-led subject such as `Handle session expiry after sleep`. In a pull request, describe the user-visible change, list the checks you ran, and link the issue if one exists.
