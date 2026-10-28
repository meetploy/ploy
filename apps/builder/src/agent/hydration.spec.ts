import { describe, expect, test } from "vitest";

import { isLazyMount, isSwapRace, waitForHydration } from "./hydration.js";

const LAZY = "ascii-lazyfs /home/user fuse.ascii-lazyfs rw,nosuid 0 0";
const REAL = "/dev/vdb /home/user ext4 rw,relatime 0 0";

/** Mount table that stays lazy for `lazyReads` reads; time advances per sleep. */
function fakeSandbox(lazyReads: number, secondsPerSleep = 1) {
	let reads = 0;
	let time = 0;
	const messages: string[] = [];
	return {
		messages,
		options: {
			readMounts: () => Promise.resolve(reads++ < lazyReads ? LAZY : REAL),
			now: () => time,
			sleep: () => {
				time += secondsPerSleep * 1000;
				return Promise.resolve();
			},
		},
		log: (level: string, message: string) => {
			messages.push(`${level}: ${message}`);
		},
	};
}

describe("isLazyMount", () => {
	test("matches only a FUSE mount at exactly the directory", () => {
		expect(isLazyMount("/home/user", `proc /proc proc rw 0 0\n${LAZY}\n`)).toBe(
			true,
		);
		expect(isLazyMount("/home/user", REAL)).toBe(false);
		expect(isLazyMount("/home", LAZY)).toBe(false);
		expect(
			isLazyMount("/home/user", "x /home/user/sub fuse.sshfs rw 0 0"),
		).toBe(false);
		expect(isLazyMount("/home/user", "")).toBe(false);
	});
});

describe("waitForHydration", () => {
	test("is a no-op without a lazy mount", async () => {
		const sandbox = fakeSandbox(0);
		expect(
			await waitForHydration("/home/user", sandbox.log, sandbox.options),
		).toBe(false);
		expect(sandbox.messages).toEqual([]);
	});

	test("waits for the swap and reports how long it took", async () => {
		const sandbox = fakeSandbox(4, 5);
		expect(
			await waitForHydration("/home/user", sandbox.log, sandbox.options),
		).toBe(true);
		expect(sandbox.messages).toEqual([
			"info: Waiting for the build environment files to finish loading...",
			"info: Build environment files loaded in 15s",
		]);
	});

	test("reports progress each minute while large environments load", async () => {
		const sandbox = fakeSandbox(5, 40);
		await waitForHydration("/home/user", sandbox.log, sandbox.options);
		expect(sandbox.messages).toEqual([
			"info: Waiting for the build environment files to finish loading...",
			"info: Still loading build environment files (60s)...",
			"info: Still loading build environment files (120s)...",
			"info: Build environment files loaded in 160s",
		]);
	});

	test("gives up and continues after the timeout", async () => {
		const sandbox = fakeSandbox(Number.POSITIVE_INFINITY, 30);
		expect(
			await waitForHydration("/home/user", sandbox.log, {
				...sandbox.options,
				timeoutSeconds: 90,
			}),
		).toBe(true);
		expect(sandbox.messages.at(-1)).toBe(
			"warning: Build environment files are still loading after 90s; continuing, the build may be slower",
		);
	});
});

describe("isSwapRace", () => {
	test("matches file errors from Boat's disk swap", () => {
		expect(
			isSwapRace(
				"Failed to install dependencies: ERR_PNPM_EIO  EIO: i/o error, rename '/home/user/project/node_modules/.pnpm/a' -> 'b'",
			),
		).toBe(true);
		expect(
			isSwapRace(
				"EXDEV: cross-device link not permitted, rename '/home/user/x.moved' -> '/home/user/x'",
			),
		).toBe(true);
	});

	test("ignores ordinary build failures", () => {
		expect(isSwapRace("Build failed: Type error in src/index.ts")).toBe(false);
		expect(isSwapRace("ETXTBSY")).toBe(false);
		expect(isSwapRace("Cannot find module 'EIOS'")).toBe(false);
	});
});
