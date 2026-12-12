---
bump: patch
---

### Changed

- Sign-in and renewal now read the picker, routes, limits and prices from one Copilot catalog. The offline tests check that an unsupported `/meta` falls back to `/models` and that an access denial clears the saved lists.
