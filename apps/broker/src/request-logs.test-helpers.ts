import { expect, vi } from "vitest";

import { db, RequestLogs, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { REQUEST_LOGS_HEADER } from "@meetploy/shared";

import type { Hono } from "hono";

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

/**
 * The columns of a row that tell more than the full hour, `id` if it is made
 * of the time (`shortid`) instead of being random.
 */
export function exactColumns(row: Record<string, unknown>): string[] {
	return Object.entries(row)
		.filter(([name, value]) =>
			value instanceof Date
				? value.getTime() % 3_600_000 !== 0
				: name === "id" && !/^[\da-f]{8}(-[\da-f]{4}){3}/.test(String(value)),
		)
		.map(([name]) => name)
		.sort();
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
