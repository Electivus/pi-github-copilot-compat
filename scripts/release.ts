// A pull request describes its change in a note under changes/ and leaves the version and CHANGELOG.md alone.
// When it reaches main, the Release workflow runs this script: it folds every note into a new CHANGELOG.md section,
// bumps the version in package.json and package-lock.json, and deletes the notes. Two open pull requests then
// touch different files, where each bumping the version made them conflict (#37 to #47).
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const notesDir = "changes";
export const noteFilePattern = /^[a-z0-9][a-z0-9-]*\.md$/;
const bumps = ["patch", "minor", "major"] as const;
export type Bump = (typeof bumps)[number];
// Keep a Changelog's order.
const sections = ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"] as const;
type Section = (typeof sections)[number];
export type Note = { bump: Bump; sections: Partial<Record<Section, string>> };

export const noteFormat = [
	"A note looks like this, with one or more of the headings " + sections.map((s) => `### ${s}`).join(", ") + ":",
	"",
	"---",
	"bump: minor",
	"---",
	"",
	"### Added",
	"",
	"- What changed for someone who uses the extension.",
].join("\n");

/** Reads one note, or throws a message that names what is wrong. */
export function parseNote(text: string): Note {
	const match = /^---\nbump: *(\S+)\n---\n([\s\S]*)$/.exec(text.replace(/\r\n/g, "\n"));
	if (!match) throw new Error("it must start with front matter that holds only `bump: patch`, `bump: minor` or `bump: major`");
	const bump = match[1] as Bump;
	if (!bumps.includes(bump)) throw new Error(`bump is \`${match[1]}\`; use patch, minor or major`);
	const parts = match[2].split(/^### +(.*)$/m);
	if (parts[0].trim() !== "") throw new Error("text comes before the first `### Added`, `### Fixed` or other heading");
	const note: Note = { bump, sections: {} };
	for (let i = 1; i < parts.length; i += 2) {
		const heading = parts[i].trim() as Section;
		const body = parts[i + 1].trim();
		if (!sections.includes(heading)) throw new Error(`\`### ${parts[i].trim()}\` is not one of ${sections.join(", ")}`);
		if (note.sections[heading] !== undefined) throw new Error(`\`### ${heading}\` appears twice`);
		if (body === "") throw new Error(`\`### ${heading}\` is empty`);
		if (/^#{1,3} /m.test(body)) throw new Error(`\`### ${heading}\` holds another heading; the release writes the \`## [version]\` heading`);
		note.sections[heading] = body;
	}
	if (parts.length === 1) throw new Error("it has no `### Added`, `### Fixed` or other heading");
	return note;
}

export function nextVersion(version: string, bump: Bump): string {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
	if (!match) throw new Error(`package.json version ${version} is not MAJOR.MINOR.PATCH`);
	const [major, minor, patch] = match.slice(1).map(Number);
	if (bump === "major") return `${major + 1}.0.0`;
	if (bump === "minor") return `${major}.${minor + 1}.0`;
	return `${major}.${minor}.${patch + 1}`;
}

/** The version and CHANGELOG.md that the notes make, in the order given. */
export function release(version: string, changelog: string, notes: Note[]): { version: string; changelog: string } {
	if (notes.length === 0) throw new Error("no notes to release");
	const bump = bumps[Math.max(...notes.map((note) => bumps.indexOf(note.bump)))];
	const next = nextVersion(version, bump);
	const body = sections
		.filter((section) => notes.some((note) => note.sections[section] !== undefined))
		.map((section) => `### ${section}\n\n${notes.flatMap((note) => note.sections[section] ?? []).join("\n")}`)
		.join("\n\n");
	const title = "# Changelog\n\n";
	if (!changelog.startsWith(title)) throw new Error("CHANGELOG.md must start with `# Changelog` and a blank line");
	return { version: next, changelog: `${title}## [${next}]\n\n${body}\n\n${changelog.slice(title.length)}` };
}

export function readNotes(dir = notesDir): { file: string; note: Note }[] {
	let files: string[];
	try {
		files = readdirSync(dir).filter((file) => file !== "README.md").sort();
	} catch {
		return [];
	}
	return files.map((file) => {
		const path = join(dir, file);
		if (!noteFilePattern.test(file)) throw new Error(`${path}: name a note with lowercase letters, digits and dashes, ending in .md`);
		try {
			return { file: path, note: parseNote(readFileSync(path, "utf8")) };
		} catch (error) {
			throw new Error(`${path}: ${(error as Error).message}\n${noteFormat}`);
		}
	});
}

function setVersion(path: string, version: string, set: (json: any) => void): void {
	const json = JSON.parse(readFileSync(path, "utf8"));
	set(json);
	writeFileSync(path, `${JSON.stringify(json, null, "\t")}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const notes = readNotes();
	if (notes.length === 0) {
		console.error(`No notes in ${notesDir}/, nothing to release.`);
		process.exit(0);
	}
	const current = JSON.parse(readFileSync("package.json", "utf8")).version;
	const result = release(current, readFileSync("CHANGELOG.md", "utf8"), notes.map(({ note }) => note));
	writeFileSync("CHANGELOG.md", result.changelog);
	setVersion("package.json", result.version, (json) => (json.version = result.version));
	// Only the two root entries: a blanket replace once changed a dependency's version too (#42).
	setVersion("package-lock.json", result.version, (json) => {
		json.version = result.version;
		json.packages[""].version = result.version;
	});
	for (const { file } of notes) rmSync(file);
	console.error(`Released ${result.version} from ${notes.map(({ file }) => file).join(", ")}.`);
	console.log(`version=${result.version}`);
}
