# Pi Copilot compatibility verification map

Use this index to choose a user journey. Keep each recipe in sync with [the driver](../drive.mjs) when the CLI or extension changes.

## Baseline preconditions

Follow [Launch and Doctor](../SKILL.md#launch) from the repository root. The driver supplies a fake account with Claude Haiku 5.5, GPT-6 Luna, and the Decisions classifier. It starts with no saved preferences. Each command gets a new home and evidence directory.

## Driving conventions

Run the exact command in the feature file. The bullets describe the actions it performs, not extra commands to enter in your own session. Use Pi's CLI flags and public RPC commands as the entry points. The TUI exposes the same extension commands, but these recipes do not test keyboard navigation or layout.

## Proof and skip reporting

Read the matching `send`, `receive`, `requests`, and `exit` records in `transcript.jsonl`. Compare the file and network effects with each feature's expected result. Keep proof after cleanup. Report any missing fixture, failed action, or untested entry point by ID with its command and reason. Do not count another path's success as proof.

## Features

- [Model selection](models.md) covers the filtered list, fuzzy startup selection, thinking levels, and context sizes.
- [Automatic effort](effort.md) covers session opt-in, request effort, restoration, opt-out, and persistent effort routes.
- [Saved defaults](defaults.md) covers global settings, restarts, removal, and one-run flags.
- [Fusion rerouting](fusion.md) covers direct-model rejection and deferred reselection on both tiers.
