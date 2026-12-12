---
bump: patch
---

### Fixed

- Switching WebSocket models in one Pi session now opens a new connection when the model ID sent to Copilot changes. The offline test in `websocket.test.ts` checks that switching back opens another connection and consecutive requests to the same model still use `previous_response_id` when eligible.
