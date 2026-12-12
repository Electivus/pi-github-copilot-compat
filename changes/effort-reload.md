---
bump: patch
---

### Fixed

- `/copilot-effort auto` no longer reports that Copilot Decisions is unavailable on an eligible model immediately after a reload. Pi session tests with simulated responses show that the next prompt uses the chosen level without a saved global default.
