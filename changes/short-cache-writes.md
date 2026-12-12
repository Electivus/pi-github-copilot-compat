---
bump: patch
---

### Fixed

- Pi's Chat Completions cost estimate now counts five-minute cache writes that Copilot lists only in `copilot_usage.token_details` ([#56](https://github.com/Electivus/pi-github-copilot-compat/issues/56)). The offline test in `test.ts` checks that Pi prices each write once, including replies with both five-minute and one-hour writes.
