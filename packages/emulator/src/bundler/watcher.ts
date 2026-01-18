import { watch, type FSWatcher } from "chokidar";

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
				ignored: ["**/node_modules/**", "**/dist/**", "**/.ploy/**", "**/.*"],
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
