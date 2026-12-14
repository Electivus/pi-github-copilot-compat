---
bump: minor
---

### Added

- Select `fusion-long` for Standard or `fusion-high-long` for High to use the routed model's full prompt budget. Tests in `fusion.test.ts` cover both routing tiers and the fallback to the plain entry when no `-long` entry exists.
