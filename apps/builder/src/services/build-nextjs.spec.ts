import { mkdir, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findPloyHandlersFile, setupNextJsProject } from "./build-nextjs.js";

describe("findPloyHandlersFile", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `build-nextjs-test-${String(Date.now())}`);
		await mkdir(testDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	it("returns null when no handlers file exists", async () => {
		expect(await findPloyHandlersFile(testDir)).toBeNull();
	});

	it("finds a ploy.ts handlers file in the project root", async () => {
		await writeFile(join(testDir, "ploy.ts"), "export default {};");

		expect(await findPloyHandlersFile(testDir)).toBe("ploy.ts");
	});

	it("finds a worker entry for Next.js + worker combos", async () => {
		await mkdir(join(testDir, "worker"), { recursive: true });
		await writeFile(
			join(testDir, "worker", "index.ts"),
			"export default { async scheduled() {} };",
		);

		expect(await findPloyHandlersFile(testDir)).toBe("worker/index.ts");
	});

	it("prefers ploy.ts over the worker entry", async () => {
		await writeFile(join(testDir, "ploy.ts"), "export default {};");
		await mkdir(join(testDir, "worker"), { recursive: true });
		await writeFile(
			join(testDir, "worker", "index.ts"),
			"export default { async scheduled() {} };",
		);

		expect(await findPloyHandlersFile(testDir)).toBe("ploy.ts");
	});
});

describe("setupNextJsProject", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = join(tmpdir(), `setup-nextjs-test-${String(Date.now())}`);
		await mkdir(join(testDir, "node_modules", "@opennextjs", "cloudflare"), {
			recursive: true,
		});
		await mkdir(join(testDir, "node_modules", "wrangler"), {
			recursive: true,
		});
	});

	afterEach(async () => {
		await rm(testDir, { recursive: true, force: true });
	});

	it("disables function name preservation in the worker bundle", async () => {
		await setupNextJsProject({
			workingDir: testDir,
			buildCommandDir: testDir,
			projectDir: testDir,
			packageManager: {
				name: "pnpm",
				installCommand: "pnpm install --frozen-lockfile",
				lockfile: "pnpm-lock.yaml",
			},
		});

		const config = JSON.parse(
			await readFile(join(testDir, "wrangler.json"), "utf-8"),
		) as { keep_names?: boolean };

		expect(config.keep_names).toBe(false);
	});
});
