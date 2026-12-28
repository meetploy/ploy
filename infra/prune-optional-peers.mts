import {
	existsSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/**
 * Removes the packages from a `pnpm deploy` directory that the service does not
 * depend on.
 *
 *     node infra/prune-optional-peers.mts DIRECTORY
 *
 * pnpm links an optional peer whenever the workspace contains the package.
 * better-auth names Next.js and drizzle-kit that way, so each service that uses
 * packages/db would ship both. A legacy deploy also installs the dependencies of
 * the workspace root. What stays are dependencies, optional dependencies and
 * required peers, starting from the package.json of the service. Do not use it
 * for a service that loads an optional peer.
 */

interface Manifest {
	name?: string;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

const [directory] = process.argv.slice(2);
if (!directory) {
	throw new Error("Usage: node infra/prune-optional-peers.mts DIRECTORY");
}
const deployment = realpathSync(directory);
const store = join(deployment, "node_modules", ".pnpm");
if (!existsSync(store)) {
	throw new Error(`${directory} is not a pnpm deployment`);
}

/** Finds a package like Node does, but never outside the deployment. */
function findPackage(from: string, name: string): string | undefined {
	for (let folder = from; ; folder = dirname(folder)) {
		const candidate = join(folder, "node_modules", name);
		if (existsSync(join(candidate, "package.json"))) {
			return realpathSync(candidate);
		}
		if (folder === deployment) {
			return undefined;
		}
	}
}

const needed = new Set([deployment]);
// A set also visits what is added while it is iterated.
for (const folder of needed) {
	const manifest = JSON.parse(
		readFileSync(join(folder, "package.json"), "utf8"),
	) as Manifest;
	const optional = manifest.optionalDependencies ?? {};
	const peers = Object.keys(manifest.peerDependencies ?? {}).filter(
		(name) => !manifest.peerDependenciesMeta?.[name]?.optional,
	);
	const dependencies = Object.keys(manifest.dependencies ?? {});
	for (const name of [...dependencies, ...Object.keys(optional), ...peers]) {
		const found = findPackage(folder, name);
		if (found) {
			needed.add(found);
		} else if (dependencies.includes(name) && !(name in optional)) {
			throw new Error(
				`${manifest.name ?? folder} needs ${name}, which is not installed`,
			);
		}
	}
}

const neededEntries = new Set(
	[...needed].map((folder) => relative(store, folder).split(sep)[0]),
);
const removed = readdirSync(store, { withFileTypes: true }).filter(
	(entry) =>
		entry.isDirectory() &&
		entry.name !== "node_modules" &&
		!neededEntries.has(entry.name),
);
for (const entry of removed) {
	rmSync(join(store, entry.name), { recursive: true });
}
console.log(
	`Kept ${String(needed.size - 1)} packages, removed ${String(removed.length)}`,
);
