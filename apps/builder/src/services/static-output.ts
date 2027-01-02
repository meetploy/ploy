import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import { addLogEntry } from "@/utils/add-log-entry.js";

import { BuildLogLevel } from "@meetploy/shared/build-enums";
import {
	isPrivateStaticEntry,
	isPrivateStaticPath,
	validateStaticOutputPath,
} from "@meetploy/tools/build";

const outputHint =
	"Set 'out' to the directory your build generates (e.g. 'out', 'dist' or 'build').";

// Check every component: lstat on the final directory alone follows linked parents.
export async function assertStaticDirectory(
	root: string,
	directory: string,
	setting: "out" | "base" = "out",
): Promise<void> {
	const [name, hint] =
		setting === "base"
			? [
					"App directory",
					"Set 'base' to the real directory of your app inside the repository.",
				]
			: ["Static output directory", outputHint];
	const path = relative(root, directory);
	const parts = path ? path.split(sep) : [];
	if (
		isAbsolute(path) ||
		parts.some((part) => part === ".." || isPrivateStaticEntry(part))
	) {
		throw new Error(
			`${name} must stay inside the project, outside .git, node_modules and .env*. ${hint}`,
		);
	}
	let current = root;
	for (const part of ["", ...parts]) {
		current = join(current, part);
		const stats = await lstat(current).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT" || error.code === "ENOTDIR") {
				return null;
			}
			throw error;
		});
		if (stats?.isSymbolicLink()) {
			throw new Error(`${name} cannot use symbolic links. ${hint}`);
		}
		if (!stats?.isDirectory()) {
			throw new Error(
				`${name} '${path || directory}' was not found or is not a directory. ${hint}`,
			);
		}
	}
}

export async function checkStaticBuild(
	workingDir: string,
	out: string,
): Promise<string> {
	validateStaticOutputPath(out);
	const directory = join(workingDir, out);
	await assertStaticDirectory(workingDir, directory);
	await visitStaticOutput(directory);
	return directory;
}

// Build validation can stop at the first page. Upload uses exactly the same filter.
export async function visitStaticOutput(
	directory: string,
	onFile?: (path: string, fullPath: string) => void,
	skipped: string[] = [],
): Promise<number> {
	let foundHtml = false;
	let size = 0;
	async function visit(dir: string): Promise<void> {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const fullPath = join(dir, entry.name);
			const path = relative(directory, fullPath).split(sep).join("/");
			if (
				isPrivateStaticPath(path) ||
				entry.name.includes("\\") ||
				entry.isSymbolicLink()
			) {
				skipped.push(path);
				continue;
			}
			if (entry.isDirectory()) {
				await visit(fullPath);
			} else if (entry.isFile()) {
				if (onFile) {
					const stats = await lstat(fullPath);
					if (!stats.isFile()) {
						skipped.push(path);
						continue;
					}
					size += stats.size;
					onFile(path, fullPath);
				}
				foundHtml ||= /\.html$/i.test(entry.name);
			}
			if (foundHtml && !onFile) {
				return;
			}
		}
	}
	await visit(directory);
	if (!foundHtml) {
		throw new Error(
			`Static output directory '${directory}' contains no publishable HTML files. ${outputHint}`,
		);
	}
	return size;
}

/** Without this, a missing file is only noticed as a 404 on the live site. */
export function logSkippedFiles(deploymentId: string, skipped: string[]): void {
	if (!skipped.length) {
		return;
	}
	const shown = skipped.slice(0, 5);
	const more = skipped.length - shown.length;
	addLogEntry(
		deploymentId,
		BuildLogLevel.WARNING,
		`Skipped ${String(skipped.length)} files or folders in the static output: ${shown.join(", ")}${more ? ` and ${String(more)} more` : ""}. Links, .git, .env* and a top-level node_modules are never published.`,
	);
}
