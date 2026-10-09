import { eq } from "drizzle-orm";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";

import {
	db,
	OrganizationStatus,
	ProjectKind,
	ProjectStatus,
	tables,
} from "@meetploy/db";
import {
	createSandboxRoutes,
	type SandboxManager,
} from "@meetploy/sandbox-core";
import { createSandboxToken } from "@meetploy/shared";

import { authorizeSandboxScope } from "./scope.js";

const suffix = String(process.hrtime.bigint());
const sourceOrg = `sbx-scope-source-${suffix}`;
const targetOrg = `sbx-scope-target-${suffix}`;
const projectId = `sbx-scope-project-${suffix}`;
let sourceToken: string;
let targetToken: string;
const info = vi.fn(() => Promise.resolve(null));
const routes = createSandboxRoutes({ info } as unknown as SandboxManager, {
	authorizeScope: authorizeSandboxScope,
});

async function request(token: string) {
	return await routes.request("/box/info", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({}),
	});
}

describe("sandbox scope revocation", () => {
	beforeAll(async () => {
		vi.stubEnv(
			"PLOY_AI_TOKEN_SECRET",
			"sandbox-scope-e2e-synthetic-secret-32-characters",
		);
		sourceToken = await createSandboxToken(sourceOrg, projectId);
		targetToken = await createSandboxToken(targetOrg, projectId);
		await db.insert(tables.organization).values([
			{ id: sourceOrg, name: "Sandbox Scope Source" },
			{ id: targetOrg, name: "Sandbox Scope Target" },
		]);
		await db.insert(tables.project).values({
			id: projectId,
			name: "sandbox-scope-e2e",
			organizationId: sourceOrg,
			kind: ProjectKind.DYNAMIC,
			deploymentUrl: `sandbox-scope-${suffix}`,
		});
	});

	beforeEach(async () => {
		info.mockClear();
		await db
			.update(tables.project)
			.set({ organizationId: sourceOrg, status: ProjectStatus.ACTIVE })
			.where(eq(tables.project.id, projectId));
		await db
			.update(tables.organization)
			.set({ status: OrganizationStatus.ACTIVE })
			.where(eq(tables.organization.id, sourceOrg));
	});

	afterAll(async () => {
		try {
			await db.delete(tables.project).where(eq(tables.project.id, projectId));
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, sourceOrg));
			await db
				.delete(tables.organization)
				.where(eq(tables.organization.id, targetOrg));
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("rejects the previous organization after a project transfer", async () => {
		expect((await request(sourceToken)).status).toBe(200);
		await db
			.update(tables.project)
			.set({ organizationId: targetOrg })
			.where(eq(tables.project.id, projectId));
		expect((await request(sourceToken)).status).toBe(401);
		expect((await request(targetToken)).status).toBe(200);
		expect(info).toHaveBeenCalledTimes(2);
	});

	test("rejects a token for a deleted project before invoking the manager", async () => {
		await db
			.update(tables.project)
			.set({ status: ProjectStatus.DELETED })
			.where(eq(tables.project.id, projectId));
		expect((await request(sourceToken)).status).toBe(401);
		expect(info).not.toHaveBeenCalled();
	});

	test("rejects a token for a deleted organization before invoking the manager", async () => {
		await db
			.update(tables.organization)
			.set({ status: OrganizationStatus.DELETED })
			.where(eq(tables.organization.id, sourceOrg));
		expect((await request(sourceToken)).status).toBe(401);
		expect(info).not.toHaveBeenCalled();
	});
});
