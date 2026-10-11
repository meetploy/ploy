import { describe, expect, test } from "vitest";

import { boxIgnoreFile, boxIgnoreRules } from "./boxignore.js";

const home = "/home/user";
const projectDir = "/home/user/project";

describe("boxIgnoreRules", () => {
	test("ignores a Next.js build's output but keeps its build cache", () => {
		expect(
			boxIgnoreRules(home, projectDir, {
				sourceDir: projectDir,
				outputDir: `${projectDir}/dist`,
				assetsDir: `${projectDir}/.open-next/assets`,
			}),
		).toEqual([
			"/project/.next/*",
			"!/project/.next/cache/",
			"/project/.open-next/",
			"/project/dist/",
			"/project/.open-next/assets/",
		]);
	});

	test("anchors monorepo outputs to the app that was built", () => {
		expect(
			boxIgnoreRules(home, projectDir, {
				sourceDir: `${projectDir}/apps/web`,
				outputDir: `${projectDir}/apps/web/out`,
			}),
		).toEqual([
			"/project/apps/web/.next/*",
			"!/project/apps/web/.next/cache/",
			"/project/apps/web/.open-next/",
			"/project/apps/web/out/",
		]);
	});

	test.each([
		["the project itself", projectDir],
		["a directory holding the sources", `${projectDir}/apps`],
		["a dependency directory", `${projectDir}/node_modules/pkg/dist`],
		["a path outside the project", "/tmp/out"],
	])("never ignores %s", (_name, outputDir) => {
		const rules = boxIgnoreRules(home, projectDir, {
			sourceDir: `${projectDir}/apps/web`,
			outputDir,
		});
		expect(rules).toEqual([
			"/project/apps/web/.next/*",
			"!/project/apps/web/.next/cache/",
			"/project/apps/web/.open-next/",
		]);
	});
});

test("boxIgnoreFile writes one rule per line", () => {
	expect(boxIgnoreFile(["/project/dist/"]).split("\n").slice(-2)).toEqual([
		"/project/dist/",
		"",
	]);
});
