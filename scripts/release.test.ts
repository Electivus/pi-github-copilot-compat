import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decide, label } from "./flag-conflicts.ts";
import { nextVersion, parseNote, release } from "./release.ts";

const note = (bump: string, body: string) => `---\nbump: ${bump}\n---\n\n${body}\n`;

test("notes from two pull requests become one CHANGELOG section with the largest bump", () => {
	const fix = parseNote(note("patch", "### Fixed\n\n- A fix."));
	const feature = parseNote(note("minor", "### Added\n\n- A feature.\n\n### Fixed\n\n- Another fix."));
	const result = release("0.17.0", "# Changelog\n\n## [0.17.0]\n\nOld.\n", [fix, feature]);
	assert.equal(result.version, "0.18.0");
	assert.equal(
		result.changelog,
		"# Changelog\n\n## [0.18.0]\n\n### Added\n\n- A feature.\n\n### Fixed\n\n- A fix.\n- Another fix.\n\n## [0.17.0]\n\nOld.\n",
	);
});

test("a version moves by the bump the notes ask for", () => {
	assert.equal(nextVersion("0.17.3", "patch"), "0.17.4");
	assert.equal(nextVersion("0.17.3", "minor"), "0.18.0");
	assert.equal(nextVersion("0.17.3", "major"), "1.0.0");
});

test("a note without a bump, with an unknown heading or with its own version heading is refused", () => {
	assert.throws(() => parseNote("### Added\n\n- x\n"), /front matter/);
	assert.throws(() => parseNote(note("huge", "### Added\n\n- x")), /patch, minor or major/);
	assert.throws(() => parseNote(note("patch", "### Improved\n\n- x")), /not one of/);
	assert.throws(() => parseNote(note("patch", "- x")), /before the first/);
	assert.throws(() => parseNote(note("patch", "### Added\n\n## [1.0.0]\n\n- x")), /another heading/);
	assert.throws(() => parseNote(note("patch", "### Added\n\n")), /empty/);
});

test("a pull request that main put in conflict is flagged once, and cleared when it merges cleanly", () => {
	assert.equal(decide(false, []), "flag");
	assert.equal(decide(false, [label]), "none");
	assert.equal(decide(true, [label]), "clear");
	assert.equal(decide(true, []), "none");
	assert.equal(decide(null, [label]), "none");
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
const scripts = join(import.meta.dirname);

/** A repository whose origin/main is this checkout's package files, and a branch made with `change`. */
function branch(change: (dir: string) => void): string {
	const dir = mkdtempSync(join(tmpdir(), "check-changes-"));
	for (const file of ["package.json", "package-lock.json", "CHANGELOG.md", "index.ts"]) cpSync(join(scripts, "..", file), join(dir, file));
	git(dir, "init", "-q", "-b", "main");
	git(dir, "add", ".");
	git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
	git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
	git(dir, "checkout", "-qb", "topic");
	change(dir);
	return dir;
}
function check(dir: string): string {
	try {
		execFileSync("node", [join(scripts, "check-changes.ts")], { cwd: dir, encoding: "utf8", stdio: "pipe", env: { ...process.env, GITHUB_BASE_REF: "" } });
		return "";
	} catch (error) {
		return (error as { stderr: string }).stderr;
	}
}

test("a branch that sets the version or adds a CHANGELOG section fails the check and names the note to write", () => {
	const bumped = branch((dir) => {
		const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
		manifest.version = "9.9.9";
		writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, "\t"));
		writeFileSync(join(dir, "CHANGELOG.md"), readFileSync(join(dir, "CHANGELOG.md"), "utf8").replace("# Changelog\n\n", "# Changelog\n\n## [9.9.9]\n\n"));
	});
	const output = check(bumped);
	assert.match(output, /package\.json: the version changed/);
	assert.match(output, /CHANGELOG\.md: this branch adds ## \[9\.9\.9\]/);
});

test("a branch that changes shipped code needs a note, and passes with one", () => {
	const dir = branch((dir) => writeFileSync(join(dir, "index.ts"), "export {};\n"));
	assert.match(check(dir), /index\.ts changed, and no note in changes\//);
	mkdirSync(join(dir, "changes"));
	writeFileSync(join(dir, "changes", "topic.md"), note("patch", "### Fixed\n\n- A fix."));
	assert.equal(check(dir), "");
});

test("deleting a note inherited from main does not count as the note a code change needs", () => {
	const dir = mkdtempSync(join(tmpdir(), "check-changes-"));
	for (const file of ["package.json", "package-lock.json", "CHANGELOG.md", "index.ts"]) cpSync(join(scripts, "..", file), join(dir, file));
	mkdirSync(join(dir, "changes"));
	writeFileSync(join(dir, "changes", "earlier.md"), note("patch", "### Fixed\n\n- A fix."));
	git(dir, "init", "-q", "-b", "main");
	git(dir, "add", ".");
	git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
	git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
	git(dir, "checkout", "-qb", "topic");
	writeFileSync(join(dir, "index.ts"), "export {};\n");
	rmSync(join(dir, "changes", "earlier.md"));
	assert.match(check(dir), /index\.ts changed, and no note/);
});

test("the release script turns a branch's notes into a version on main and deletes them", () => {
	const dir = branch((dir) => {
		mkdirSync(join(dir, "changes"));
		writeFileSync(join(dir, "changes", "topic.md"), note("minor", "### Added\n\n- A feature."));
	});
	const before = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
	const output = execFileSync("node", [join(scripts, "release.ts")], { cwd: dir, encoding: "utf8", stdio: "pipe" });
	const after = nextVersion(before, "minor");
	assert.equal(output, `version=${after}\n`);
	assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version, after);
	const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
	assert.deepEqual([lock.version, lock.packages[""].version], [after, after]);
	assert.ok(readFileSync(join(dir, "CHANGELOG.md"), "utf8").startsWith(`# Changelog\n\n## [${after}]\n\n### Added\n\n- A feature.\n\n## [`));
	assert.equal(existsSync(join(dir, "changes", "topic.md")), false);
	// Only the version lines move in the JSON files.
	const diff = git(dir, "diff", "--numstat", "--", "package.json", "package-lock.json");
	assert.equal(diff, "2\t2\tpackage-lock.json\n1\t1\tpackage.json\n");
});
