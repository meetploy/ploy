import { mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { detectViteCloudflareProject } from "./project-detector.js";

describe("detectViteCloudflareProject", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `project-detector-test-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	test("detects a Cloudflare Vite project from the local package.json", async () => {
		await writeFile(
			join(testDir, "package.json"),
			JSON.stringify({
				devDependencies: {
					"@cloudflare/vite-plugin": "^1.0.0",
				},
			}),
			"utf-8",
		);
		await writeFile(
			join(testDir, "vite.config.ts"),
			"export default {};",
			"utf-8",
		);

		await expect(detectViteCloudflareProject(testDir)).resolves.toBe(
			"vite.config.ts",
		);
	});

	test("detects a Cloudflare Vite project when the dependency is declared in an ancestor package.json", async () => {
		await writeFile(
			join(testDir, "package.json"),
			JSON.stringify({
				private: true,
				devDependencies: {
					"@cloudflare/vite-plugin": "^1.0.0",
				},
			}),
			"utf-8",
		);

		const appDir = join(testDir, "apps", "site");
		await mkdir(appDir, { recursive: true });
		await writeFile(
			join(appDir, "vite.config.ts"),
			"export default {};",
			"utf-8",
		);

		await expect(detectViteCloudflareProject(appDir)).resolves.toBe(
			"vite.config.ts",
		);
	});

	test("does not detect a plain Vite project without the Cloudflare plugin", async () => {
		await writeFile(
			join(testDir, "package.json"),
			JSON.stringify({
				devDependencies: {
					vite: "^6.0.0",
				},
			}),
			"utf-8",
		);
		await writeFile(
			join(testDir, "vite.config.ts"),
			"export default {};",
			"utf-8",
		);

		await expect(detectViteCloudflareProject(testDir)).resolves.toBeNull();
	});
});
