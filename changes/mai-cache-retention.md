---
bump: patch
---

### Fixed

- With `PI_CACHE_RETENTION=long`, direct and Fusion requests to `mai-code-2-ws` and `mai-code-2-flash-ws` omit the `prompt_cache_retention` field that Copilot rejected in [#53](https://github.com/Electivus/pi-github-copilot-compat/issues/53). Offline tests in `fusion.test.ts` check that Pi 1.9.1 still sends the session's cache key.
