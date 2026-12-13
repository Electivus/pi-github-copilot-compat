---
bump: minor
---

### Added

- `fusion` and `fusion-high` can opt into Pi's native cache warming on builds with the proposed [virtual route callback](https://github.com/Electivus/electivus-pi/pull/1). Pi 1.10.0 does not support it. Offline tests in `fusion.test.ts` check that the extension stops confirming a replaced route and a route due for renewal.
