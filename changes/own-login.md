---
bump: patch
---

### Changed

- The login and the token renewal are now the extension's own code (`auth.ts`) instead of Pi's built-in GitHub Copilot OAuth. They make the same requests with the same OAuth app and store the same credential fields, so no new login is needed. `auth.test.ts` checks the device flow, the token mint, the endpoint from `proxy-ep` and the model-policy setup offline against Pi 1.9.1.
