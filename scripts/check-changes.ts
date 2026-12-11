// Every pull request that set its own version conflicted with the next one (#37 to #47), so a branch describes its
// change in a note under changes/ and the Release workflow sets the version on main. This check fails a branch that
// edits the version or adds a CHANGELOG.md section, one that changes shipped code without a note, and a bad note.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { noteFormat, notesDir, readNotes } from "./release.ts";

const problems: string[] = [];
try {
	readNotes();
} catch (error) {
	problems.push((error as Error).message);
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const base = `origin/${process.env.GITHUB_BASE_REF || "main"}`;
let mergeBase: string | undefined;
try {
	mergeBase = git("merge-base", base, "HEAD");
} catch {
	console.error(`check-changes: ${base} is not fetched, so the branch's diff was not checked. Run git fetch origin main.`);
}

if (mergeBase) {
	const version = (text: string) => JSON.parse(text).version as string;
	const show = (path: string) => git("show", `${mergeBase}:${path}`);
	if (version(show("package.json")) !== version(readFileSync("package.json", "utf8"))) {
		problems.push("package.json: the version changed. The Release workflow sets it on main from the notes in changes/.");
	}
	const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
	const baseLock = JSON.parse(show("package-lock.json"));
	if (lock.version !== baseLock.version || lock.packages[""].version !== baseLock.packages[""].version) {
		problems.push("package-lock.json: the root version changed. The Release workflow sets it on main.");
	}
	const added = git("diff", mergeBase, "--", "CHANGELOG.md")
		.split("\n")
		.filter((line) => /^\+## /.test(line));
	if (added.length > 0) {
		problems.push(`CHANGELOG.md: this branch adds ${added.map((l) => l.slice(1)).join(", ")}. Write a note in ${notesDir}/ instead; the Release workflow adds the section.`);
	}
	// Uncommitted files count too, so the check gives the same answer before and after a commit.
	const changed = git("diff", "--name-only", mergeBase).split("\n").filter(Boolean);
	const untracked = git("ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean);
	const files = [...changed, ...untracked];
	const shipped = files.filter((file) => /^[^/]+\.ts$/.test(file) && !/(^|\.)test\.ts$/.test(file));
	// A deleted note shows in the diff too; only a note that is still there releases the change.
	const hasNote = files.some((file) => file.startsWith(`${notesDir}/`) && file !== `${notesDir}/README.md` && existsSync(file));
	if (shipped.length > 0 && !hasNote) {
		problems.push(`${shipped.join(", ")} changed, and no note in ${notesDir}/ says what changed for users. Add ${notesDir}/<branch-topic>.md.\n${noteFormat}`);
	}
}

if (problems.length > 0) {
	console.error(problems.join("\n\n"));
	process.exit(1);
}
