import { randomBytes } from "node:crypto";

import { expect, test } from "vitest";

import { cleanupTestDatabase, setupTestDatabase } from "./e2e-utils.js";
import { db } from "../../packages/db/src/index.js";

import type { TestDatabaseConfig } from "./e2e-utils.js";

test("auth E2E fixtures have explicit production branch metadata and clean it up", async () => {
	const id = `auth-fixture-${randomBytes(6).toString("hex")}`;
	const config: TestDatabaseConfig = {
		organizationId: `${id}-org`,
		projectId: id,
		deploymentId: `${id}-dep`,
		deploymentUrl: `${id}.example.test`,
		deploymentBaseUrl: `http://${id}.example.test`,
		authBinding: { bindingName: "AUTH_DB" },
	};
	try {
		await setupTestDatabase(config);
		const project = await db.query.project.findFirst({
			where: { id },
			with: { repository: true },
		});
		expect(project?.repository?.defaultBranch).toBe("main");
		expect(project?.repository?.userId).toBe(`${id}-auth-owner`);
	} finally {
		await cleanupTestDatabase(config);
	}
	expect(
		await db.query.repository.findFirst({
			where: { id: `${id}-auth-repository` },
		}),
	).toBeUndefined();
	expect(
		await db.query.user.findFirst({ where: { id: `${id}-auth-owner` } }),
	).toBeUndefined();
});
