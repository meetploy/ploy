import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Boat serves a fresh or resumed sandbox's home directory from a lazy FUSE
 * mount and swaps in the fully loaded disk once every file has arrived: 10-40s
 * for a typical branch cache, minutes for a multi-GB node_modules. Reads, new
 * files and running binaries work across the swap, so the agent starts right
 * away (which also lets Boat record which files a build opens first and fetch
 * those first next time), and so do the install and build: Boat handles
 * writes, renames and deletes during loading like a local disk. A rename that
 * races the swap itself can still fail with EXDEV, so a build failing that way
 * waits for the swap and retries once (see isSwapRace). Without a lazy mount
 * (Docker, an already loaded or reused sandbox) none of this applies.
 */
export const HYDRATION_WAIT_SECONDS = 600;

type Level = "info" | "warning";

export interface HydrationOptions {
	readMounts?: () => Promise<string>;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	timeoutSeconds?: number;
}

export function readMounts(): Promise<string> {
	return readFile("/proc/mounts", "utf8").catch(() => "");
}

/** Whether `/proc/mounts` lists `dir` itself as a FUSE mount point. */
export function isLazyMount(dir: string, mounts: string): boolean {
	return mounts.split("\n").some((line) => {
		const [, mountPoint, type] = line.split(" ");
		return mountPoint === dir && type?.startsWith("fuse");
	});
}

/**
 * Wait until `dir` is no longer served from the lazy mount, reporting progress
 * each minute. Returns whether there was anything to wait for. Gives up after
 * `timeoutSeconds` and continues, since the build may still succeed.
 */
export async function waitForHydration(
	dir: string,
	log: (level: Level, message: string) => void,
	options: HydrationOptions = {},
): Promise<boolean> {
	const read = options.readMounts ?? readMounts;
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? ((ms: number) => delay(ms));
	const timeoutSeconds = options.timeoutSeconds ?? HYDRATION_WAIT_SECONDS;
	if (!isLazyMount(dir, await read())) {
		return false;
	}
	const start = now();
	const elapsed = () => Math.floor((now() - start) / 1000);
	log("info", "Waiting for the build environment files to finish loading...");
	let report = 60;
	while (isLazyMount(dir, await read())) {
		if (elapsed() >= timeoutSeconds) {
			log(
				"warning",
				`Build environment files are still loading after ${String(timeoutSeconds)}s; continuing, the build may be slower`,
			);
			return true;
		}
		if (elapsed() >= report) {
			log(
				"info",
				`Still loading build environment files (${String(report)}s)...`,
			);
			report += 60;
		}
		await sleep(1000);
	}
	log("info", `Build environment files loaded in ${String(elapsed())}s`);
	return true;
}
/**
 * Whether a build failure looks like a file operation that raced Boat's disk
 * swap (`EXDEV` on a rename) or a write into the lazy layer (`EIO`), which a
 * retry on the loaded disk fixes.
 */
export function isSwapRace(failure: string): boolean {
	return /\b(EXDEV|EIO)\b/.test(failure);
}
