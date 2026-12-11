---
bump: patch
---

### Fixed

- `pi --list-models` and the picker listed every entry of the extension, including models the account cannot call and the Chat Completions entry of models served over Responses, because Pi applies a provider's model filter only to its built-in providers (`provider-composer.js` in Pi 1.9.1 and 1.10.0). The extension now filters its own list at each refresh. Seen on December 11, 2026 with Pi 1.10.0 and a Business account, where `claude-fable-5.2` answered HTTP 400 `model_not_supported` and `mai-code-2-flash` HTTP 400 `unsupported_api_for_model`; the test `after a refresh the provider lists only the entries the credential allows, as Pi applies no filter to it` checks the fix offline against Pi 1.9.1.
