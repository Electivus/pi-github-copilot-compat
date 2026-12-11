// A CHANGELOG claim from a live run must say where it ran. Reviews of #35 and #47 found runs without the account type
// or the Pi version, so every sentence that starts with "Measured" must name all three.
// Notes in changes/ become CHANGELOG.md sections, so they are checked the same way.
import { readdirSync, readFileSync } from "node:fs";

const required: [string, RegExp][] = [
	["the account type, such as `a Copilot Business account`", /\b(Business|Enterprise|Individual|Pro\+?|Free) account\b/],
	["the Pi version, such as `Pi 1.9.1`", /\bPi \d+\.\d+(\.\d+)?\b/],
	["the date, such as `December 11, 2026`", /\b(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}\b/],
];

let notes: string[] = [];
try {
	notes = readdirSync("changes").filter((file) => file.endsWith(".md") && file !== "README.md").map((file) => `changes/${file}`);
} catch {}
const problems = ["CHANGELOG.md", ...notes].flatMap((path) => readFileSync(path, "utf8").split("\n").flatMap((line, index) =>
	// A sentence runs to the next period that ends a word and is followed by a space and a capital letter.
	line.split(/(?<=[a-z0-9)`]\.)\s+(?=[A-Z])/).flatMap((sentence) => {
		if (!/^(- )?Measured\b/.test(sentence.trimStart())) return [];
		const missing = required.filter(([, pattern]) => !pattern.test(sentence)).map(([name]) => name);
		return missing.length === 0 ? [] : [`${path}:${index + 1}: "${sentence.slice(0, 80)}…" lacks ${missing.join(", ")}`];
	}),
));
if (problems.length > 0) {
	console.error(problems.join("\n"));
	console.error("Fix: name the account type, the Pi version and the date in the same sentence, as AGENTS.md requires.");
	process.exit(1);
}
