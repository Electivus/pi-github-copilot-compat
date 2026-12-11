# Agent instructions

Before you push, run `npm ci --ignore-scripts`, `npm run check` and `npm test`. CI runs the same three commands.

## Rules and what enforces them

Each rule comes from a mistake that happened at least twice. When a change breaks a rule again, enforce the rule in code in that change, with structure, a type, a check or a test, and update its row.

| Rule | What enforces it |
| --- | --- |
| Bump `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` to the same version in the same branch. Pi releases them together. With two copies of `pi-ai` in `package-lock.json`, tsc rejects `pi.registerProvider(provider)` with TS2345 (#8, #9, #14, #15). | `scripts/check-lockfile.ts` runs first in `npm run check`. It fails on a second copy of a peer dependency and names the fix. The Dependabot group `pi` puts every `@earendil-works` package in one version update. A security update that bumps `pi-coding-agent` alone still fails the check, so bump `pi-ai` in its branch, as #27 did. |
| Pass a converted Chat Completions model through `forRequest` in `index.ts` before Pi or a request uses it. `forRequest` applies the reasoning levels that the credential declares. Pi's own entry for the model has Pi's built-in levels (#1, and the review of #23). | One test per path: "a converted model sends only the reasoning effort Copilot declared for it" in `test.ts`, and "a Chat Completions route whose model declares … returns and sends the nearest declared level" in `fusion.test.ts`. A new path needs its own test. |
| In `README.md` and `CHANGELOG.md`, state only what a run or the code shows, and say which one. For a run, give the account type, the Pi version and the date. Limit each claim to the cases that were run. | `scripts/check-changelog.ts` runs in `npm run check` and fails on a `CHANGELOG.md` sentence that starts with "Measured" and lacks the account type, the Pi version or the date (#35, #47). The rest is not automatic: the independent verifier found claims beyond the evidence in #1, #4, #6, #10, #13, #19, #20 and #25. |
