---
bump: patch
---

### Changed

- Releases now come from notes in `changes/`: a pull request adds a note and leaves the version and `CHANGELOG.md` alone, and after the merge the Release workflow writes the version and the section. Nothing changes in the extension itself. Shown offline by the tests in `scripts/release.test.ts`; the workflow's first run on `main` is the first live run.
