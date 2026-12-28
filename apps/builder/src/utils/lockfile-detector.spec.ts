import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	detectPackageManager,
	findPackageManager,
} from "./lockfile-detector.js";

describe("detectPackageManager", () => {
	let dir: string;

	beforeEach(async () => {
		vi.stubEnv("TEST", "");
		dir = await mkdtemp(join(tmpdir(), "lockfile-detector-"));
		await writeFile(join(dir, "package.json"), "{}");
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(dir, { recursive: true, force: true });
	});

	it("detects the package manager from its lockfile", async () => {
		await writeFile(join(dir, "yarn.lock"), "");
		await expect(detectPackageManager(dir)).resolves.toMatchObject({
			name: "yarn",
		});
		await expect(findPackageManager(dir)).resolves.toMatchObject({
			name: "yarn",
		});
	});

	it("explains that Bun lockfiles are not supported", async () => {
		await writeFile(join(dir, "bun.lock"), "");
		await expect(detectPackageManager(dir)).rejects.toThrow(
			"Found bun.lock, but Bun is not supported",
		);
	});

	it("fails without a lockfile", async () => {
		await expect(findPackageManager(dir)).resolves.toBeNull();
		await expect(detectPackageManager(dir)).rejects.toThrow(
			"No lockfile found",
		);
	});
});
