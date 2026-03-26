import { basename } from "node:path";

import { watch, type FSWatcher } from "chokidar";

import * as logger from "@/utils/logger.js";

export interface FileWatcher {
	start: () => void;
	stop: () => void;
}

// Directory names that should never be watched.
// Hidden dirs (starting with .) are handled separately.
const IGNORED_DIRS = new Set(["node_modules", "dist", "coverage", "build"]);

// File names that should never trigger a rebuild notification.
const IGNORED_FILES = new Set([
	"pnpm-lock.yaml",
	"package-lock.json",
	"yarn.lock",
]);

/**
 * Chokidar v4 `ignored` must be a function, regex, or exact path — not a glob.
 * This function checks both directory and file ignore rules.
 */
function isIgnored(filePath: string): boolean {
	const name = basename(filePath);

	// Ignore hidden files and directories (starting with .)
	if (name.startsWith(".")) {
		return true;
	}

	// Ignore specific directory names
	if (IGNORED_DIRS.has(name)) {
		return true;
	}

	// Ignore specific file names
	if (IGNORED_FILES.has(name)) {
		return true;
	}

	// Ignore .log files
	if (name.endsWith(".log")) {
		return true;
	}

	return false;
}

export function createFileWatcher(
	srcDir: string,
	onRebuild: () => Promise<void>,
): FileWatcher {
	let watcher: FSWatcher | null = null;
	let debounceTimer: ReturnType<typeof setTimeout> | null = null;
	let isRebuilding = false;

	function shouldRebuild(filePath: string): boolean {
		const extensions = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"];
		return extensions.some((ext) => filePath.endsWith(ext));
	}

	function scheduleRebuild(): void {
		if (debounceTimer) {
			clearTimeout(debounceTimer);
		}

		debounceTimer = setTimeout(() => {
			if (isRebuilding) {
				return;
			}

			isRebuilding = true;
			onRebuild()
				.finally(() => {
					isRebuilding = false;
				})
				.catch(() => {});
		}, 100);
	}

	return {
		start() {
			if (watcher) {
				return;
			}

			watcher = watch(srcDir, {
				persistent: true,
				ignoreInitial: true,
				ignored: isIgnored,
			});

			watcher.on("error", (err) => {
				const error = err as NodeJS.ErrnoException;
				if (error.code !== "EMFILE") {
					logger.error(`File watcher error: ${error.message || String(err)}`);
				}
			});

			watcher.on("change", (filePath) => {
				if (shouldRebuild(filePath)) {
					scheduleRebuild();
				}
			});

			watcher.on("add", (filePath) => {
				if (shouldRebuild(filePath)) {
					scheduleRebuild();
				}
			});

			watcher.on("unlink", (filePath) => {
				if (shouldRebuild(filePath)) {
					scheduleRebuild();
				}
			});
		},

		stop() {
			if (debounceTimer) {
				clearTimeout(debounceTimer);
				debounceTimer = null;
			}

			if (watcher) {
				void watcher.close();
				watcher = null;
			}
		},
	};
}
