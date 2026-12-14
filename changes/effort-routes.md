---
bump: minor
---

### Added

- With automatic effort on, you can save rules in `copilot-effort-routes.json` to select `low`, `medium`, `high`, `xhigh` or `max` for specific tasks. The offline Pi sessions in `effort.test.ts` check the Decisions request and the effort sent on direct and Fusion models.

### Changed

- Automatic effort now uses VS Code's criteria for `low`, `medium`, and `high`. The offline test in `effort.test.ts` checks the criteria sent to Decisions and the level used when neither the `max` nor the `xhigh` rule matches.
