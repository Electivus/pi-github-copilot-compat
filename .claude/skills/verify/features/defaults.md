# Saved defaults

Save automatic effort, earlier request context, and early Fusion checks across Pi sessions, or enable them for one invocation.

## Sub-features

- `defaults-save` creates three preferences.
- `defaults-restart` reads the saved values in a new process.
- `defaults-clear` removes all three defaults.
- `defaults-flags` enables the options without saving them.

## How to get to it (user POV)

Use `/copilot-effort status` to compare current and global values. Change a default with the commands below. The corresponding startup flags are `--copilot-auto-effort`, `--copilot-effort-context`, and `--copilot-fusion-early`.

## Driving it with Pi RPC

Preconditions: Doctor passes. Use only the disposable profile. All three Pi processes in this journey must share it.

Run `.claude/skills/verify/drive.mjs defaults`.

- **Save.** Send `/copilot-effort auto --global`, `/copilot-effort context on --global`, and `/copilot-effort early on --global`. Check the `markers` record for three empty files named `copilot-auto-effort`, `copilot-effort-context`, and `copilot-fusion-early`.
- **Restart.** Start Pi without the flags. Send `/copilot-effort status`. All three lines must report on and `Global default on.`.
- **Clear.** Send `/copilot-effort off --global`, `/copilot-effort context off --global`, and `/copilot-effort early off --global`. Expect no markers.
- **Override.** Restart with all three flags. Send `/copilot-effort status`. Expect current values on, all global defaults off, and no markers. The whole journey sends no requests.

## Gotchas

`/copilot-effort off` without `--global` only pauses the session. A new empty profile for each restart would discard the very settings under test. These checks cover the options, not the contents of a classifier request or an early route change.
