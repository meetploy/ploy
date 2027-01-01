import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import {
	isPrivateStaticEntry,
	validateStaticOutputPath,
} from "@meetploy/tools/build";

const outputHint =
	"Set 'out' to the directory your build generates (e.g. 'out', 'dist' or 'build').";

// Check every component: lstat on the final directory alone follows linked parents.
export async function assertStaticDirectory(
	root: string,
	directory: string,
): Promise<void> {
	const path = relative(root, directory);
	const parts = path ? path.split(sep) : [];
	if (
		isAbsolute(path) ||
		parts.some((part) => part === ".." || isPrivateStaticEntry(part))
	) {
		throw new Error(
			`Static output must stay inside the project. ${outputHint}`,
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
			throw new Error(
				`Static output directory cannot use symbolic links. ${outputHint}`,
			);
		}
		if (!stats?.isDirectory()) {
			throw new Error(
				`Static output directory '${path || directory}' was not found or is not a directory. ${outputHint}`,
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
): Promise<number> {
	let foundHtml = false;
	let size = 0;
	async function visit(dir: string): Promise<void> {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (
				isPrivateStaticEntry(entry.name) ||
				entry.name.includes("\\") ||
				entry.isSymbolicLink()
			) {
				continue;
			}
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				await visit(fullPath);
			} else if (entry.isFile()) {
				if (onFile) {
					const stats = await lstat(fullPath);
					if (!stats.isFile()) {
						continue;
					}
					size += stats.size;
					onFile(relative(directory, fullPath).split(sep).join("/"), fullPath);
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
