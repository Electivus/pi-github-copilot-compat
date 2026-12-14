# Automatic effort

Let Copilot choose a thinking level for one request without changing the manual level for later requests.

## Sub-features

- `effort-enable` turns automatic effort on for this session.
- `effort-restore` uses the classifier's level for the reply and restores the manual level.
- `effort-disable` returns to manual requests without a classifier call.
- `effort-routes` reads saved rules on a direct model and on Fusion after a restart.

## How to get to it (user POV)

Start Pi with `--model github-copilot-compat/claude-haiku-5.5 --thinking high`. While idle, use `/copilot-effort`, `/copilot-effort auto`, and `/copilot-effort off`. For [effort routes](../../../../README.md#save-effort-routes), put `copilot-effort-routes.json` in the Pi agent directory and restart Pi. For the other persistent settings and startup flags, see [Saved defaults](defaults.md).

## Driving it with Pi RPC

Preconditions: Doctor passes. For this journey the fixture offers `low`, `medium`, `high`, `xhigh`, and `max`. It returns a score of zero for the first request.

Run `.claude/skills/verify/drive.mjs effort`.

- **Enable.** Send `/copilot-effort` and expect off. Send `/copilot-effort auto` and expect on. Neither action sends a request.
- **Classify.** Send `Rename a local variable`. Expect one `/v1/decisions` request for `gpt-6-luna-decisions`, then one `/chat/completions` request at `low`. The Haiku reply must record `low`. After settlement, `get_state` must show `high`.
- **Disable.** Send `/copilot-effort off`, then `Use my manual level`. Expect only a chat request at `high` and a reply at `high`. The marker list must stay empty.
- **Route on a direct model.** Create `copilot-effort-routes.json` in the disposable agent directory with an `xhigh` rule for migrations and a `max` rule for proofs. Restart Pi. Check that automatic effort is still off, then run `/copilot-effort auto --global`. Send `Plan a database migration`. Expect one decision and one Haiku request at `xhigh`. Check that Pi restores the starting level.
- **Route on Fusion.** Restart Pi with the same profile. Select `fusion` and send `Prove this sort is stable`. Repeat on `fusion-long`. Each time, expect one `/auto` on the `balance` tier, one decision, and one Haiku request at `max`.

## Gotchas

A short confirmation such as `continue` can reuse a decision. Keep the two prompts distinct. A reply at the manual level after a classifier failure is not a successful automatic choice.
