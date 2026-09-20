import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { importPloyHandlers } from "./handlers-source.js";

interface LoadedHandlers {
	scheduled?: () => void;
	message?: () => void;
}

describe("importPloyHandlers", () => {
	const originalCwd = process.cwd();
	let scratchDir: string;

	beforeEach(async () => {
		scratchDir = await mkdtemp(join(tmpdir(), "ploy-handlers-"));
		await writeFile(
			join(scratchDir, "package.json"),
			JSON.stringify({ name: "scratch", type: "module" }),
		);
		process.chdir(scratchDir);
	});

	afterEach(async () => {
		process.chdir(originalCwd);
		await rm(scratchDir, { recursive: true, force: true });
	});

	it("loads a worker entry, the path the builder bundles as handlers.js", async () => {
		await mkdir(join(scratchDir, "worker"), { recursive: true });
		await writeFile(
			join(scratchDir, "worker", "index.mjs"),
			"export default { scheduled() {} };\n",
		);

		const loaded = await importPloyHandlers<LoadedHandlers>();

		expect(loaded?.path).toBe("worker/index.mjs");
		expect(typeof loaded?.handlers.scheduled).toBe("function");
	});

	it("loads a module that only exports a scheduled handler", async () => {
		await writeFile(
			join(scratchDir, "ploy.js"),
			"export const scheduled = () => {};\n",
		);

		const loaded = await importPloyHandlers<LoadedHandlers>();

		expect(loaded?.path).toBe("ploy.js");
		expect(typeof loaded?.handlers.scheduled).toBe("function");
	});

	it("returns null when the project has no handlers file", async () => {
		expect(await importPloyHandlers<LoadedHandlers>()).toBeNull();
	});
});
