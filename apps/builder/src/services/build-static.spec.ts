import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { execStream } from "@/utils/exec-stream.js";

import { buildCheckout, buildFromDirectory } from "./build.js";
import { checkStaticBuild } from "./static-output.js";

vi.mock("@/utils/exec-stream.js", () => ({
	execStream: vi.fn(async () => ({ exitCode: 0 })),
}));
vi.mock("@/utils/log-build-tool-versions.js", () => ({
	logBuildToolVersions: vi.fn(),
}));

describe("static builds", () => {
	let projectDir: string;
	beforeEach(async () => {
		vi.clearAllMocks();
		projectDir = await mkdtemp(join(tmpdir(), "ploy-static-"));
		await writeFile(join(projectDir, "package.json"), "{}");
		await writeFile(join(projectDir, "pnpm-lock.yaml"), "");
	});
	afterEach(async () => {
		await rm(projectDir, { recursive: true, force: true });
	});

	test("reports the missing default output and suggests framework directories after the build", async () => {
		await expect(
			buildCheckout({ projectDir, projectKind: "static" }),
		).rejects.toThrow(/'out'.*not found.*dist.*build/);
		expect(execStream).toHaveBeenCalledWith(
			"pnpm run build",
			expect.anything(),
		);
	});

	test("uses the effective config, not the dashboard kind or output, and accepts nested pages", async () => {
		await writeFile(
			join(projectDir, "ploy.yaml"),
			"kind: static\nbuild: pnpm build\nout: public/site\n",
		);
		const output = join(projectDir, "public/site");
		await mkdir(join(output, "docs"), { recursive: true });
		await writeFile(join(output, "docs", "page.HTML"), "page");
		const result = await buildCheckout({
			projectDir,
			projectKind: "dynamic",
			customOutDir: ".",
		});
		expect(result.outputDir).toBe(output);
		expect(execStream).toHaveBeenCalledWith("pnpm build", expect.anything());
	});

	test("rejects an inherited binding before installing dependencies", async () => {
		await writeFile(
			join(projectDir, "ploy.yaml"),
			"kind: worker\nqueue:\n  TASKS: tasks\n",
		);
		await mkdir(join(projectDir, "site"));
		await writeFile(
			join(projectDir, "site/ploy.yaml"),
			"extends: ../ploy.yaml\nkind: static\nbuild: pnpm build\n",
		);
		await expect(
			buildCheckout({
				projectDir,
				projectKind: "dynamic",
				ployConfigPath: "site/ploy.yaml",
			}),
		).rejects.toThrow(/kind: static.*queue/);
		expect(execStream).not.toHaveBeenCalled();
	});

	test("checks the effective static kind even without a kind in the provided config", async () => {
		const result = await buildFromDirectory({
			projectDir,
			projectKind: "static",
			ployConfig: { ai: true },
		});
		expect(result.error).toMatch(/kind: static.*ai/);
		expect(execStream).not.toHaveBeenCalled();
	});

	test.each([
		".",
		"./.",
		"",
		"..",
		"dist/../src",
		"/dist",
		"C:\\dist",
		"a/.git/site",
		"node_modules/site",
		".env.test",
	])('rejects unsafe dashboard out "%s"', async (customOutDir) => {
		await expect(
			buildCheckout({ projectDir, projectKind: "static", customOutDir }),
		).rejects.toThrow(/'out'/);
		expect(execStream).not.toHaveBeenCalled();
	});

	test("rejects a regular file instead of an output directory", async () => {
		await writeFile(join(projectDir, "out"), "file");
		await expect(checkStaticBuild(projectDir, "out")).rejects.toThrow(
			/not a directory.*dist/,
		);
	});

	test("rejects symbolic links in any output or base component", async () => {
		await mkdir(join(projectDir, "real"));
		await writeFile(join(projectDir, "real/index.html"), "private");
		await symlink(projectDir, join(projectDir, "alias"));
		await expect(checkStaticBuild(projectDir, "alias")).rejects.toThrow(
			"symbolic links",
		);
		await expect(checkStaticBuild(projectDir, "alias/real")).rejects.toThrow(
			"symbolic links",
		);
		await expect(
			buildCheckout({
				projectDir,
				projectKind: "static",
				baseDirectory: "alias/real",
			}),
		).rejects.toThrow(/^App directory cannot use symbolic links\. Set 'base'/);
	});

	test("does not count private files or links as HTML", async () => {
		const output = join(projectDir, "out");
		await mkdir(join(output, "node_modules"), { recursive: true });
		await writeFile(join(output, "node_modules/index.html"), "private");
		await writeFile(join(output, ".env.html"), "private");
		await writeFile(join(output, "main.js"), "script");
		await symlink(".env.html", join(output, "index.html"));
		await symlink(output, join(output, "loop"));
		await expect(checkStaticBuild(projectDir, "out")).rejects.toThrow(
			/no publishable HTML.*dist.*build/,
		);
	});
});
