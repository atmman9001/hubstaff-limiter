# Hubstaff Limiter

Set a time limit for a Hubstaff project on macOS. Start the timer in Hubstaff and keep the limiter running in a terminal. When the session reaches its limit, the limiter stops the selected project's timer and sends a macOS notification.

## Requirements

- macOS with the Hubstaff desktop app installed at `/Applications/Hubstaff.app`.
- Node.js 22.18 or later in the 22.x series, or Node.js 24 or later.

## Install

```sh
git clone https://github.com/atmman9001/hubstaff-limiter.git
cd hubstaff-limiter
npm ci
npm link
```

For a run from the repository folder, you can use `node work.ts` in place of `hubstaff-limiter` with the same options.

## Start a session

1. Open Hubstaff and sign in.
2. Run `hubstaff-limiter` in an interactive terminal.
3. Select a project and enter a limit, such as `45s`, `90m`, or `2h30m15s`.
4. Start or resume the timer in Hubstaff. Keep the terminal open while the limiter monitors the project.

The limiter counts tracked time for the selected project from its first reading. Progress carries across midnight, and the limiter waits when you switch to another project.

## Resume or reset a session

| Action | Command |
| --- | --- |
| Stop monitoring and keep the saved session | Press `Ctrl+C` |
| Continue monitoring a saved session | `hubstaff-limiter --resume` |
| Clear a saved session | `hubstaff-limiter --reset` |

To change the limit for an open session, reset it and create a new one with the new limit. The limiter saves sessions in `~/Library/Application Support/hubstaff-limiter/sessions.json` and removes them after more than six hours without monitoring.

## Run tests

```sh
npm test
npm run test:coverage
```

The tests use a temporary session store and mock Hubstaff commands, so they can run with the Hubstaff app closed.
