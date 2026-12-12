# Automatic effort

Let Copilot choose a thinking level for one request without changing the manual level for later requests.

## Sub-features

- `effort-enable` turns automatic effort on for this session.
- `effort-restore` uses the classifier's level for the reply and restores the manual level.
- `effort-disable` returns to manual requests without a classifier call.

## How to get to it (user POV)

Start Pi with `--model github-copilot-compat/claude-haiku-5.5 --thinking high`. While idle, use `/copilot-effort`, `/copilot-effort auto`, and `/copilot-effort off`. For persistent settings and startup flags, see [Saved defaults](defaults.md).

## Driving it with Pi RPC

Preconditions: Doctor passes. The account must offer Decisions and at least two supported automatic levels. The fixture returns score zero.

Run `.claude/skills/verify/drive.mjs effort`.

- **Enable.** Send `/copilot-effort` and expect off. Send `/copilot-effort auto` and expect on. Neither action sends a request.
- **Classify.** Send `Rename a local variable`. Expect one `/v1/decisions` request for `gpt-6-luna-decisions`, then one `/chat/completions` request at `low`. The Haiku reply must record `low`. After settlement, `get_state` must show `high`.
- **Disable.** Send `/copilot-effort off`, then `Use my manual level`. Expect only a chat request at `high` and a reply at `high`. The marker list must stay empty.

## Gotchas

A short confirmation such as `continue` can reuse a decision. Keep the two prompts distinct. A reply at the manual level after a classifier failure is not a successful automatic choice.
