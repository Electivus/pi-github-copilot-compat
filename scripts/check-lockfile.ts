// Pi passes the types of its own packages to the extension, so each peer dependency must have one copy here.
// With two copies of @earendil-works/pi-ai, tsc rejects pi.registerProvider(provider) with TS2345.
import { readFileSync } from "node:fs";

type Manifest = { peerDependencies?: Record<string, string> };
type Lockfile = { packages: Record<string, { version?: string }> };

const manifest: Manifest = JSON.parse(readFileSync("package.json", "utf8"));
const lockfile: Lockfile = JSON.parse(readFileSync("package-lock.json", "utf8"));
const peers = Object.keys(manifest.peerDependencies ?? {});
const duplicated = peers.flatMap((name) => {
	const copies = Object.entries(lockfile.packages).filter(([path]) => path.endsWith(`node_modules/${name}`));
	if (copies.length < 2) return [];
	const listed = copies.map(([path, { version }]) => `  ${path} ${version}`);
	return [`package-lock.json holds ${copies.length} copies of ${name}:`, ...listed];
});
if (duplicated.length > 0) {
	console.error(duplicated.join("\n"));
	console.error(
		`Fix: set ${peers.join(" and ")} to the same version in package.json devDependencies, then run npm install. ` +
			"Pi releases them together, so a pull request that bumps one bumps the other in the same branch.",
	);
	process.exit(1);
}
