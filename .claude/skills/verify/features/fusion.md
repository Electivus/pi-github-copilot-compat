# Fusion rerouting

Ask Fusion to choose again on the next user request without interrupting the current route.

## Sub-features

- `fusion-direct` explains why a direct model cannot reroute.
- `fusion-tiers` uses Standard and High with their respective routing tiers.
- `fusion-defer` keeps the initial route until the next prompt after a manual request.

## How to get to it (user POV)

Select `fusion` or `fusion-high` under `github-copilot-compat` with Pi RPC `set_model`. Send a prompt, then run `/copilot-reroute` while idle. Compare with the command on direct Haiku.

## Driving it with Pi RPC

Preconditions: Doctor passes. The fixture routes both tiers to Haiku and supplies no scheduled route checks.

Run `.claude/skills/verify/drive.mjs fusion`.

- **Reject a direct model.** Send `/copilot-reroute` on Haiku. Expect `Select a Copilot Fusion model first.` and no requests.
- **Select.** Run the remaining steps on both `fusion` and `fusion-high`. Send `Start a task`. Expect one `/auto` with `balance` for Standard or `intelligence` for High, then one Haiku chat reply.
- **Reuse.** Send `Explain the same task`. Expect one chat request and no `/auto`.
- **Defer.** Send `/copilot-reroute` twice. Both notices must promise a choice on the next request. Each `requests` record must be empty.
- **Reselect.** Send `Change the task`. Expect exactly one new `/auto` on the selected tier, then one Haiku chat reply.

## Gotchas

A new selection can return the same model. The request sequence proves reselection. The notice or an unchanged model name alone cannot prove it.
