import { access, readFile, rm } from "fs/promises";
import { join } from "path";

import { afterAll, describe, expect, test } from "vitest";

import { buildFromDirectory } from "../../apps/worker/src/services/build.js";

describe("simple-worker build", () => {
	const projectDir = join(import.meta.dirname, ".");
	const distDir = join(projectDir, "dist");

	afterAll(async () => {
		// Clean up build artifacts after tests
		try {
			await rm(distDir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors
		}
	});

	test("builds simple worker project", async () => {
		// Clean up any previous build artifacts
		try {
			await rm(distDir, { recursive: true, force: true });
		} catch {
			// Ignore if doesn't exist
		}

		// Build the simple worker project
		const result = await buildFromDirectory({
			projectDir,
			projectKind: "dynamic",
		});

		// Build should succeed
		expect(result.error).toBeUndefined();
		expect(result.success).toBe(true);

		// Build should output to correct directory
		expect(result.outputDir).toBe(distDir);

		// Output directory should exist
		await expect(access(result.outputDir)).resolves.toBeUndefined();

		// Should produce index.js as main worker file
		const indexPath = join(result.outputDir, "index.js");
		await expect(access(indexPath)).resolves.toBeUndefined();

		// Worker output should contain fetch handler
		const content = await readFile(indexPath, "utf-8");
		expect(content).toContain("fetch");
		expect(content).toContain("hi!");
	}, 120000);
});
