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

From the repository folder, you can use `node work.ts` to run the command.

## Start a session

1. Open Hubstaff and sign in.
2. Run `hubstaff-limiter` in an interactive terminal.
3. If the session menu appears, choose **New session**. Select a project and enter a limit, such as `45s`, `90m`, or `2h30m15s`, or choose **Reuse last settings**.
4. Start or resume the timer in Hubstaff. Keep the terminal open while the limiter monitors the project.

The limiter checks Hubstaff once a second and counts tracked time for the selected project from its first reading. Progress carries across midnight, and the limiter waits when you switch to another project.

**Reuse last settings** starts a fresh session at zero with the previous project and limit. The option appears when Hubstaff lists the project and the project has no open session.

## Resume or reset a session

Run `hubstaff-limiter` to see open sessions with their tracked time and limit. Select a session and choose **Continue** to resume monitoring, **Reset** to clear the session, or **Back** to return to the list.

Press `Ctrl+C` to stop monitoring and keep the saved session.

To change the limit for an open session, reset it and create a new one with the new limit.

## Local data

Both files live in `~/Library/Application Support/hubstaff-limiter/`.

| File | Contents | Retention |
| --- | --- | --- |
| `sessions.json` | Saved sessions, including projects, limits, progress, and the last Hubstaff readings | **Reset** clears the selected session. The limiter clears a record after more than six hours without monitoring when it next checks the store. |
| `last-session-settings.json` | The project ID and limit from the most recent session setup | The settings survive expiry and reset. Setting up a new session replaces them. |

## Run tests

```sh
npm test
npm run test:coverage
```

The tests use a temporary session store and mock Hubstaff commands, so they can run with the Hubstaff app closed.
