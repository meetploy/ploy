import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { buildCheckout } from "../../apps/builder/src/services/build.js";
import { uploadToS3 } from "../../apps/builder/src/services/upload.js";
import {
	createE2EContext,
	setupE2EServices,
	teardownE2EServices,
} from "../../vitest/setup/e2e-utils.js";

describe("Next.js static export", () => {
	const ctx = createE2EContext({
		testSuiteName: "nextjs-static",
		projectDirname: import.meta.dirname,
	});
	ctx.testConfig.projectKind = "static";
	ctx.testConfig.deploymentKind = "static";

	beforeAll(async () => {
		await setupE2EServices(ctx);
	}, 60_000);

	afterAll(async () => {
		await teardownE2EServices(ctx);
	});

	test("serves generated pages and the exported 404 without a worker", async () => {
		const build = await buildCheckout({
			projectDir: ctx.projectDir,
			projectKind: "dynamic",
		});
		expect(build.ployConfig?.kind).toBe("static");
		expect(build.outputDir).toBe(join(ctx.projectDir, "out"));
		expect(await readFile(join(build.outputDir, "404.html"), "utf8")).toContain(
			"Not in this field guide",
		);

		const { projectId, deploymentId, deploymentBaseUrl } = ctx.testConfig;
		const upload = await uploadToS3(
			build.outputDir,
			projectId,
			deploymentId,
			"static",
		);
		expect(upload.error).toBeUndefined();
		expect(upload.success).toBe(true);

		for (const [path, status, title] of [
			["/", 200, "Static field guide"],
			["/guide/birds", 200, "Field notes on birds"],
			["/guide/trees", 200, "Field notes on trees"],
			["/guide/missing", 404, "Not in this field guide"],
		] as const) {
			const response = await fetch(new URL(path, deploymentBaseUrl), {
				headers: { Accept: "text/html" },
			});
			expect(response.status, path).toBe(status);
			expect(await response.text(), path).toContain(title);
		}
	}, 180_000);
});
