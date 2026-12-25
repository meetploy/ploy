import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	ensurePloyHandlerRoute,
	hasPloyHandlerRoute,
} from "./handler-route.js";

describe("ensurePloyHandlerRoute", () => {
	const originalCwd = process.cwd();
	let scratchDir: string;

	beforeEach(async () => {
		scratchDir = await mkdtemp(join(tmpdir(), "ploy-handler-route-"));
		process.chdir(scratchDir);
	});

	afterEach(async () => {
		process.chdir(originalCwd);
		await rm(scratchDir, { recursive: true, force: true });
	});

	it("creates the route in an app-router project", async () => {
		await mkdir(join(scratchDir, "app"), { recursive: true });
		await writeFile(join(scratchDir, "tsconfig.json"), "{}");

		const result = await ensurePloyHandlerRoute();

		expect(result).toEqual({
			status: "created",
			path: join("app", "ploy-handler", "[[...path]]", "route.ts"),
		});
		const contents = await readFile(
			join(scratchDir, "app", "ploy-handler", "[[...path]]", "route.ts"),
			"utf-8",
		);
		expect(contents).toContain(
			'export { GET, POST } from "@meetploy/nextjs/handler";',
		);
	});

	it("uses the src/app directory when that is the app router", async () => {
		await mkdir(join(scratchDir, "src", "app"), { recursive: true });
		await writeFile(join(scratchDir, "tsconfig.json"), "{}");

		const result = await ensurePloyHandlerRoute();

		expect(result.path).toBe(
			join("src", "app", "ploy-handler", "[[...path]]", "route.ts"),
		);
	});

	it("writes JavaScript for a project without TypeScript", async () => {
		await mkdir(join(scratchDir, "app"), { recursive: true });

		const result = await ensurePloyHandlerRoute();

		expect(result.path).toBe(
			join("app", "ploy-handler", "[[...path]]", "route.js"),
		);
	});

	it("leaves an existing route untouched", async () => {
		const routeDir = join(scratchDir, "app", "ploy-handler", "[[...path]]");
		await mkdir(routeDir, { recursive: true });
		await writeFile(join(routeDir, "route.ts"), "// mine\n");

		const result = await ensurePloyHandlerRoute();

		expect(result.status).toBe("exists");
		expect(await readFile(join(routeDir, "route.ts"), "utf-8")).toBe(
			"// mine\n",
		);
	});

	it("accepts a route mounted without the catch-all segment", async () => {
		const routeDir = join(scratchDir, "app", "ploy-handler");
		await mkdir(routeDir, { recursive: true });
		await writeFile(join(routeDir, "route.js"), "// mine\n");

		expect((await ensurePloyHandlerRoute()).status).toBe("exists");
	});

	it("skips a project with no app directory", async () => {
		await mkdir(join(scratchDir, "pages"), { recursive: true });

		expect(await ensurePloyHandlerRoute()).toEqual({ status: "skipped" });
	});

	it.each([
		["app/ploy-handler/route.ts", true],
		["app/ploy-handler/[[...path]]/route.mjs", true],
		["src/app/(internal)/ploy-handler/route.js", true],
		["pages/ploy-handler.ts", true],
		["src/pages/ploy-handler/[[...path]].tsx", true],
		["app/components/ploy-handler.tsx", false],
		["app/ploy-handler/helpers.ts", false],
		["pages/api/ploy-handler.ts", false],
		["ploy-handler/route.ts", false],
	])("looks for the route in %s: %s", async (file, expected) => {
		await mkdir(dirname(join(scratchDir, file)), { recursive: true });
		await writeFile(join(scratchDir, file), "");
		expect(await hasPloyHandlerRoute()).toBe(expected);
	});
});
