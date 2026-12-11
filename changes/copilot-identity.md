---
bump: patch
---

### Changed

- The headers that identify the extension to Copilot (`User-Agent`, `Editor-Version`, `Editor-Plugin-Version`, `Copilot-Integration-Id`) now come from `identity.ts` instead of Pi's built-in Copilot catalog. The values are the same as Pi 1.9.1 sends, so requests do not change. Tests in `test.ts` and `fusion.test.ts` pin them on the /models, Chat Completions, /auto and WebSocket requests.
