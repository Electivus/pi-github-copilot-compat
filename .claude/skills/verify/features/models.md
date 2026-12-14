# Model selection

Choose a model the account offers and check its context size and available thinking levels before sending a prompt.

## Sub-features

- `models-list` shows only the eligible entries.
- `models-start` prefers the recommended size for a fuzzy match.
- `models-switch` selects the long variant and the WebSocket entry by exact ID.

## How to get to it (user POV)

- List models with `--list-models github-copilot-compat`.
- Start Pi with `--model github-copilot-compat/haiku-5.5`.
- In Pi RPC, use `get_available_models` and `set_model` for provider `github-copilot-compat`.

## Driving it with Pi RPC

Preconditions: Doctor passes. The fixture gives Haiku two context sizes and Luna one.

Run `.claude/skills/verify/drive.mjs models`.

- **List.** Compare the CLI table with `get_available_models`. Both must offer exactly `claude-haiku-5.5`, `claude-haiku-5.5-long`, `gpt-6-luna-ws`, `fusion`, `fusion-long`, `fusion-high`, and `fusion-high-long` for this provider.
- **Start.** Check `get_state` after the fuzzy selection. Expect plain Haiku with a 100,000-token window. `get_available_thinking_levels` must return only `low`, `medium`, and `high`.
- **Switch.** Select `claude-haiku-5.5-long`, then `gpt-6-luna-ws`. After each selection, `get_state` must show the requested ID and a window of 175,000 and 272,000 tokens, respectively. Expect no requests.

## Gotchas

These sizes belong to the fixture. Selecting a known ID directly can bypass picker filtering. Check both lists. Selecting a WebSocket model does not open a socket.
