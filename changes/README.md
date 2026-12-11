# Change notes

A pull request that changes what users get adds one note here, such as `changes/fusion-retry.md`, and leaves the version in `package.json` and the sections of `CHANGELOG.md` alone. Two open pull requests then touch different files and do not conflict.

```markdown
---
bump: minor
---

### Added

- What changed for someone who uses the extension, and what shows it: a test, the code, or a run with the account type, the Pi version and the date.
```

`bump` is `patch` for a fix, `minor` for a feature, and `major` for a change that breaks a setup. The headings are those of `CHANGELOG.md`: `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed` and `Security`.

After each push to `main`, the Release workflow runs `scripts/release.ts`. It puts every note into one new `CHANGELOG.md` section, raises the version by the largest bump, deletes the notes and pushes the result to `main`. `npm run check` runs `scripts/check-changes.ts`, which fails a branch that sets the version, adds a `CHANGELOG.md` section, or changes a root `.ts` file other than a test without a note.
