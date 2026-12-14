---
name: verify
description: Verify pi-github-copilot-compat in the checkout's Pi CLI and RPC mode. Use after changes to model selection, automatic effort, saved defaults, or Fusion rerouting. Runs offline with a disposable profile.
---

# Verify pi-github-copilot-compat

Read the [feature map](features/README.md) first. Drive the real Pi CLI and this checkout's `index.ts`. Never point the driver at a personal Pi profile.

## Launch

Use Node.js 24 or newer on macOS or Linux. Run commands from the repository root. Install the locked dependencies once in a fresh checkout:

```sh
npm ci --ignore-scripts
```

Do not reinstall while another drive uses `node_modules`. No build, server, login, or port is required. Each invocation launches its own Pi subprocess and waits for it to exit. Drives can run in parallel after setup.

## Doctor

Start here and rerun this check if a drive fails:

```sh
.claude/skills/verify/drive.mjs doctor
```

Require exit zero and `PASS doctor`. This check reads the following without changing preferences:

- `--version` matches the Pi dependency in `package.json`.
- `get_commands` attributes `copilot-effort` and `copilot-reroute` to this checkout's `index.ts`.
- `get_state` shows Pi idle on the fixture's Haiku model. `get_available_models` includes that model.
- `/copilot-effort status` reports automatic effort off. No preference markers or requests appear.

## Drive

Run the matching journey. Each command starts fresh. Follow every entry point in its feature file before reporting full coverage.

```sh
.claude/skills/verify/drive.mjs models
.claude/skills/verify/drive.mjs effort
.claude/skills/verify/drive.mjs defaults
.claude/skills/verify/drive.mjs fusion
```

Pi accepts slash commands through RPC `prompt`. Require the notification and disposition `handled`. For a text prompt, wait for the assistant reply and `agent_settled`. A `started` response alone proves nothing.

## Evidence

Keep the directory printed after `Evidence:` for each run. It lives under the system temporary directory with a `pi-compat-` prefix. Copy it before the OS purges temporary files if the proof needs to last longer.

- `transcript.jsonl` records CLI arguments and output, RPC actions and replies, notices, marker names and sizes, request groups, errors, and child exits. Check the action and the resulting state. Require a final `pass` record and exit zero.
- `network.jsonl` records requests at the simulated Copilot boundary. Compare the sequence with the recipe. An empty file is expected for doctor, models, and defaults. A `blocked` record fails the run.

Use public Pi commands, not extension internals. Confirm settings on disk and after restart. Confirm routing and effort against the requests, not just the footer. Report the journey, entry points, Pi version, and evidence path. Label the results offline. They do not prove live authentication, service responses, billing, WebSocket traffic, or TUI rendering.

## Cleanup

The driver closes its child's stdin, waits for exit, and removes only its own `work/` directory, including on assertion failure. Check each `launch` PID against its `exit` record. Confirm `work/` is gone and both logs remain. After a hard interruption, check the PID and exact command against the transcript before stopping a surviving child. Remove only that run's `work/`. Never kill by process name.

## Helpers

[drive.mjs](drive.mjs) starts the local `node_modules/.bin/pi` with `--mode rpc --no-session` over private pipes. It creates an empty home and agent directory, then seeds a synthetic catalog in the temporary `auth.json`. The effort and defaults journeys reuse that profile across restarts.

`--offline` disables Pi's startup checks, not inference. The driver uses `node --import` with [offline.mjs](offline.mjs) to block socket connections before startup. It passes the same file to Pi with `-e` to supply Decisions, Fusion, and Chat Completions replies after Pi initializes HTTP. Run the fixture only through the driver. Do not substitute the live probes in `scripts/`.
