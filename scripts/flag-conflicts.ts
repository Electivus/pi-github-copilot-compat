// GitHub runs no pull_request workflow on a branch that conflicts with its base, so a session that waits for CI on
// such a branch waits forever (#45). The Conflicts workflow runs this after each push to main: it labels and comments
// on every open pull request that main has put in conflict, and takes the label off once the branch merges cleanly.
import { fileURLToPath } from "node:url";

export const label = "merge conflict";
const marker = "<!-- flag-conflicts -->";
export const comment = `${marker}
This branch now conflicts with \`main\`, so CI will not run on it and no check will arrive. Merge \`main\` into the branch, resolve the conflict and push:

\`\`\`
git fetch origin main && git merge origin/main
\`\`\`

Do not rebase or force-push. The \`${label}\` label comes off on the next push to \`main\` after the branch merges cleanly.`;

export type Action = "flag" | "clear" | "none";

/** GitHub reports `mergeable: null` while it is still computing; such a pull request is left as it is. */
export function decide(mergeable: boolean | null, labels: string[]): Action {
	const flagged = labels.includes(label);
	if (mergeable === false && !flagged) return "flag";
	if (mergeable === true && flagged) return "clear";
	return "none";
}

type Pull = { number: number; mergeable: boolean | null; labels: { name: string }[] };

async function main(): Promise<void> {
	const repo = process.env.GITHUB_REPOSITORY;
	const token = process.env.GITHUB_TOKEN;
	if (!repo || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN must be set");
	const api = async (path: string, init: RequestInit = {}): Promise<any> => {
		const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
			...init,
			headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
		});
		if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path}: HTTP ${response.status} ${await response.text()}`);
		return response.status === 204 ? undefined : response.json();
	};
	const open: { number: number }[] = await api("/pulls?state=open&per_page=100");
	for (const { number } of open) {
		// Reading a pull request starts the mergeability computation; it usually ends within seconds.
		let pull: Pull = await api(`/pulls/${number}`);
		for (let attempt = 0; pull.mergeable === null && attempt < 6; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 5000));
			pull = await api(`/pulls/${number}`);
		}
		const action = decide(pull.mergeable, pull.labels.map(({ name }) => name));
		console.log(`#${number}: mergeable=${pull.mergeable} -> ${action}`);
		if (action === "flag") {
			await api(`/issues/${number}/labels`, { method: "POST", body: JSON.stringify({ labels: [label] }) });
			await api(`/issues/${number}/comments`, { method: "POST", body: JSON.stringify({ body: comment }) });
		} else if (action === "clear") {
			await api(`/issues/${number}/labels/${encodeURIComponent(label)}`, { method: "DELETE" });
		}
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
