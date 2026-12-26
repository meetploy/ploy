import { expect, vi } from "vitest";

import { db, RequestLogs, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { REQUEST_LOGS_HEADER } from "@meetploy/shared";

import type { Hono } from "hono";

export { exactColumns } from "@meetploy/db/testing/exact-columns";

export interface SeededProject {
	organizationId: string;
	projectId: string;
	deploymentId: string;
	deploymentHost: string;
	requestLogs: RequestLogs;
}

/** An active project with a deployment, in an organization of its own. */
export async function seedProject(
	requestLogs: RequestLogs,
): Promise<SeededProject> {
	const organizationId = `jobs-org-${requestLogs}`;
	const projectId = `jobs-project-${requestLogs}`;
	const deploymentId = `jobs-deployment-${requestLogs}`;
	await db
		.insert(tables.organization)
		.values({ id: organizationId, name: requestLogs, credits: "1000" });
	await db.insert(tables.project).values({
		id: projectId,
		name: projectId,
		organizationId,
		deploymentUrl: projectId,
		latestDeploymentId: deploymentId,
		requestLogs,
	});
	await db.insert(tables.deployment).values({
		id: deploymentId,
		projectId,
		commitSha: "abc123",
		commitMessage: "test",
		branch: "main",
		sanitizedBranch: "main",
		url: `${projectId}.example.test`,
	});
	return {
		organizationId,
		projectId,
		deploymentId,
		deploymentHost: `${projectId}.example.test`,
		requestLogs,
	};
}

export const callHeaders = ({ requestLogs }: SeededProject) => ({
	"Content-Type": "application/json",
	...(requestLogs === RequestLogs.FULL ? {} : { [REQUEST_LOGS_HEADER]: "off" }),
});

/** A call as the handler makes it for a request of the project. */
export async function callAs<T>(
	app: Hono,
	project: SeededProject,
	path: string,
	body: object,
): Promise<T> {
	const response = await app.request(path, {
		method: "POST",
		headers: callHeaders(project),
		body: JSON.stringify({
			organizationId: project.organizationId,
			sourceProjectId: project.projectId,
			sourceDeploymentId: project.deploymentId,
			deploymentHost: project.deploymentHost,
			...body,
		}),
	});
	expect(response.status).toBe(200);
	return (await response.json()) as T;
}

/** Records the lines a broker logs, after they were shortened. */
export function recordLines() {
	const lines: string[] = [];
	const { logger: named, unbound } = logger as unknown as Record<
		"logger" | "unbound",
		Record<string, (...args: unknown[]) => void>
	>;
	for (const target of new Set([named, unbound])) {
		for (const level of ["info", "warn", "error"]) {
			vi.spyOn(target, level).mockImplementation((...args) => {
				lines.push(JSON.stringify([level, ...args]));
			});
		}
	}
	return lines;
}
