import { watch, type FSWatcher } from "chokidar";

import * as logger from "@/utils/logger.js";

export interface FileWatcher {
	start: () => void;
	stop: () => void;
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

		debounceTimer = setTimeout(async () => {
			if (isRebuilding) {
				return;
			}

			isRebuilding = true;
			try {
				await onRebuild();
			} finally {
				isRebuilding = false;
			}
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
				ignored: [
					"**/node_modules/**",
					"**/dist/**",
					"**/.*", // All hidden files and directories
					"**/.*/**", // All contents inside hidden directories
					"**/coverage/**",
					"**/build/**",
					"**/*.log",
					"**/pnpm-lock.yaml",
					"**/package-lock.json",
					"**/yarn.lock",
				],
			});

			watcher.on("error", (err) => {
				// Log but don't crash on EMFILE errors - the watcher may still work
				// for some directories even if it can't watch all of them
				const error = err as NodeJS.ErrnoException;
				if (error.code === "EMFILE") {
					logger.warn(
						"Warning: Too many open files. Some file changes may not be detected.",
					);
					logger.warn(
						"Consider increasing your system's file descriptor limit (ulimit -n).",
					);
				} else {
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
				watcher.close();
				watcher = null;
			}
		},
	};
}
