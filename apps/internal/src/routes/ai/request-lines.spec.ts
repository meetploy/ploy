import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";

import { app } from "@/index.js";

import { db, eq, OrganizationPlan, RequestLogs, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { createAIToken } from "@meetploy/shared";

const suffix = randomUUID();
const organizationId = `ai-lines-${suffix}`;
const projectOf = (requestLogs: RequestLogs) => `ai-${requestLogs}-${suffix}`;
const lines: string[] = [];

beforeAll(async () => {
	vi.stubEnv("PLOY_AI_TOKEN_SECRET", "a-test-secret-of-at-least-32-characters");
	await db.insert(tables.organization).values({
		id: organizationId,
		name: "AI lines",
		plan: OrganizationPlan.PRO,
	});
	for (const requestLogs of [RequestLogs.OFF, RequestLogs.FULL]) {
		await db.insert(tables.project).values({
			id: projectOf(requestLogs),
			name: "AI lines",
			organizationId,
			deploymentUrl: projectOf(requestLogs),
			ai: true,
			requestLogs,
		});
	}
	const { unbound } = logger as unknown as {
		unbound: Record<string, (...args: unknown[]) => void>;
	};
	for (const level of ["info", "warn", "error"]) {
		vi.spyOn(unbound, level).mockImplementation((...args) => {
			lines.push(JSON.stringify(args));
		});
	}
});

beforeEach(() => {
	lines.length = 0;
});

afterAll(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await db
		.delete(tables.organization)
		.where(eq(tables.organization.id, organizationId));
});

async function rejected(requestLogs: RequestLogs): Promise<string> {
	const token = await createAIToken(projectOf(requestLogs));
	const response = await app.request("/ai/v1/of-anna", {
		method: "POST",
		headers: { authorization: `Bearer ${token}` },
	});
	expect(response.status).toBe(404);
	return lines.join();
}

test("an AI request of a project with request logs off is not named", async () => {
	const written = await rejected(RequestLogs.OFF);
	expect(written).toContain("AI route rejected");
	expect(written).not.toMatch(new RegExp(`${suffix}|of-anna`));
});

test("an AI request of another project is named as before", async () => {
	expect(await rejected(RequestLogs.FULL)).toContain(
		projectOf(RequestLogs.FULL),
	);
});
