---
bump: minor
---

### Added

- A model that Copilot's catalog allows for the account and Pi's built-in catalog does not have now appears in the picker, with its name, context sizes, output limit, prices, image support and thinking levels from the catalog. A login also turns on the policy of such a model when it lists an endpoint this provider uses. The tests `a model Copilot's catalog lists and Pi's catalog does not still gets an entry` and `a login turns on the policy of a new model only when this provider can serve it` in `test.ts` show this offline against Pi 1.9.1.

### Fixed

- Prices are read when the catalog names the cache price `cache_read_price`, as API version 2026-09-21 does, as well as `cache_price` (code in `index.ts`).
