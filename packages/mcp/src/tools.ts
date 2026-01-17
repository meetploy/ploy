import {
	and,
	count,
	desc,
	eq,
	gte,
	inArray,
	sql,
	tables,
	ProjectStatus,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";

import type {
	ListProjectsInput,
	GetProjectDetailsInput,
	ListDeploymentsInput,
	GetDeploymentLogsInput,
	GetAnalyticsInput,
	GetLiveLogsInput,
	GetRequestLogsInput,
} from "./tool-definitions.js";
import type {
	db as dbType,
	DeploymentStatus,
	DeploymentLogLevel,
	LiveLogLevel,
} from "@meetploy/db";

export interface McpToolContext {
	userId: string;
	organizationIds: string[];
	db: typeof dbType;
}

function getTimeThreshold(timeRange: string): Date {
	const now = new Date();
	const thresholds: Record<string, number> = {
		"30s": 30 * 1000,
		"1m": 60 * 1000,
		"2m": 2 * 60 * 1000,
		"5m": 5 * 60 * 1000,
		"30m": 30 * 60 * 1000,
		"1h": 60 * 60 * 1000,
		"4h": 4 * 60 * 60 * 1000,
		"12h": 12 * 60 * 60 * 1000,
		"24h": 24 * 60 * 60 * 1000,
		"7d": 7 * 24 * 60 * 60 * 1000,
		"30d": 30 * 24 * 60 * 60 * 1000,
	};
	return new Date(now.getTime() - (thresholds[timeRange] || thresholds["24h"]));
}

export function createMcpTools(context: McpToolContext) {
	const { organizationIds, db: database } = context;

	async function listProjects(input: ListProjectsInput) {
		logger.info("MCP tool: list_projects", { input });

		// Verify user has access to this organization
		if (!organizationIds.includes(input.organizationId)) {
			throw new Error(
				"Access denied: You do not have access to this organization",
			);
		}

		const projects = await database.query.project.findMany({
			where: {
				organizationId: input.organizationId,
				...(input.status
					? { status: input.status as ProjectStatus }
					: { status: { ne: ProjectStatus.DELETED } }),
			},
			limit: input.limit,
			orderBy: { updatedAt: "desc" },
			with: {
				repository: {
					columns: {
						id: true,
						name: true,
						fullName: true,
					},
				},
			},
		});

		return {
			projects: projects.map((p) => ({
				id: p.id,
				name: p.name,
				description: p.description,
				status: p.status,
				kind: p.kind,
				visibility: p.visibility,
				deploymentUrl: p.deploymentUrl,
				latestDeploymentId: p.latestDeploymentId,
				repository: p.repository
					? {
							id: p.repository.id,
							name: p.repository.name,
							fullName: p.repository.fullName,
						}
					: null,
				createdAt: p.createdAt.toISOString(),
				updatedAt: p.updatedAt.toISOString(),
			})),
			total: projects.length,
		};
	}

	async function getProjectDetails(input: GetProjectDetailsInput) {
		logger.info("MCP tool: get_project_details", { input });

		const project = await database.query.project.findFirst({
			where: {
				id: input.projectId,
				organizationId: { in: organizationIds },
			},
			with: {
				repository: true,
				organization: {
					columns: {
						id: true,
						name: true,
						plan: true,
					},
				},
			},
		});

		if (!project) {
			throw new Error("Project not found or you do not have access");
		}

		// Get latest deployment
		const latestDeployment = project.latestDeploymentId
			? await database.query.deployment.findFirst({
					where: { id: project.latestDeploymentId },
				})
			: null;

		// Get deployment stats
		const [deploymentStats] = await database
			.select({
				total: count(),
				successful: sql<number>`count(*) filter (where ${tables.deployment.status} = 'success')`,
				failed: sql<number>`count(*) filter (where ${tables.deployment.status} = 'failure')`,
			})
			.from(tables.deployment)
			.where(eq(tables.deployment.projectId, input.projectId));

		return {
			project: {
				id: project.id,
				name: project.name,
				description: project.description,
				status: project.status,
				kind: project.kind,
				visibility: project.visibility,
				deploymentUrl: project.deploymentUrl,
				baseDirectory: project.baseDirectory,
				outputDirectory: project.outputDirectory,
				buildCommand: project.buildCommand,
				monorepo: project.monorepo,
				ai: project.ai,
				createdAt: project.createdAt.toISOString(),
				updatedAt: project.updatedAt.toISOString(),
			},
			organization: project.organization,
			repository: project.repository
				? {
						id: project.repository.id,
						name: project.repository.name,
						fullName: project.repository.fullName,
						defaultBranch: project.repository.defaultBranch,
						language: project.repository.language,
						url: project.repository.url,
					}
				: null,
			latestDeployment: latestDeployment
				? {
						id: latestDeployment.id,
						status: latestDeployment.status,
						commitSha: latestDeployment.commitSha,
						commitMessage: latestDeployment.commitMessage,
						branch: latestDeployment.branch,
						url: latestDeployment.url,
						createdAt: latestDeployment.createdAt.toISOString(),
						completedAt: latestDeployment.completedAt?.toISOString(),
					}
				: null,
			stats: {
				totalDeployments: deploymentStats?.total || 0,
				successfulDeployments: deploymentStats?.successful || 0,
				failedDeployments: deploymentStats?.failed || 0,
				successRate:
					deploymentStats?.total > 0
						? Math.round(
								((deploymentStats.successful || 0) / deploymentStats.total) *
									100,
							)
						: 0,
			},
		};
	}

	async function listDeployments(input: ListDeploymentsInput) {
		logger.info("MCP tool: list_deployments", { input });

		// Build project filter
		let projectIds: string[] = [];

		if (input.projectId) {
			// Verify project belongs to user's organizations
			const project = await database.query.project.findFirst({
				where: {
					id: input.projectId,
					organizationId: { in: organizationIds },
				},
			});
			if (!project) {
				throw new Error("Project not found or you do not have access");
			}
			projectIds = [input.projectId];
		} else if (input.organizationId) {
			if (!organizationIds.includes(input.organizationId)) {
				throw new Error(
					"Access denied: You do not have access to this organization",
				);
			}
			// Get all projects in the org
			const orgProjects = await database.query.project.findMany({
				where: { organizationId: input.organizationId },
				columns: { id: true },
			});
			projectIds = orgProjects.map((p) => p.id);
		} else {
			// Get all projects in user's orgs
			const userProjects = await database.query.project.findMany({
				where: { organizationId: { in: organizationIds } },
				columns: { id: true },
			});
			projectIds = userProjects.map((p) => p.id);
		}

		if (projectIds.length === 0) {
			return { deployments: [], total: 0 };
		}

		// Build conditions for raw query
		const conditions = [inArray(tables.deployment.projectId, projectIds)];

		if (input.status) {
			conditions.push(
				eq(tables.deployment.status, input.status as DeploymentStatus),
			);
		}

		if (input.branch) {
			conditions.push(eq(tables.deployment.branch, input.branch));
		}

		const deployments = await database
			.select({
				id: tables.deployment.id,
				projectId: tables.deployment.projectId,
				status: tables.deployment.status,
				commitSha: tables.deployment.commitSha,
				commitMessage: tables.deployment.commitMessage,
				branch: tables.deployment.branch,
				url: tables.deployment.url,
				errorMessage: tables.deployment.errorMessage,
				filesProcessed: tables.deployment.filesProcessed,
				uploadedFiles: tables.deployment.uploadedFiles,
				createdAt: tables.deployment.createdAt,
				startedAt: tables.deployment.startedAt,
				completedAt: tables.deployment.completedAt,
			})
			.from(tables.deployment)
			.where(and(...conditions))
			.orderBy(desc(tables.deployment.createdAt))
			.limit(input.limit || 20);

		return {
			deployments: deployments.map((d) => ({
				id: d.id,
				projectId: d.projectId,
				status: d.status,
				commitSha: d.commitSha,
				commitMessage: d.commitMessage,
				branch: d.branch,
				url: d.url,
				errorMessage: d.errorMessage,
				filesProcessed: d.filesProcessed,
				uploadedFiles: d.uploadedFiles,
				createdAt: d.createdAt.toISOString(),
				startedAt: d.startedAt?.toISOString(),
				completedAt: d.completedAt?.toISOString(),
			})),
			total: deployments.length,
		};
	}

	async function getDeploymentLogs(input: GetDeploymentLogsInput) {
		logger.info("MCP tool: get_deployment_logs", { input });

		// Verify deployment belongs to user's project
		const deployment = await database.query.deployment.findFirst({
			where: { id: input.deploymentId },
			with: {
				project: {
					columns: {
						id: true,
						organizationId: true,
					},
				},
			},
		});

		if (
			!deployment ||
			!deployment.project ||
			!organizationIds.includes(deployment.project.organizationId)
		) {
			throw new Error("Deployment not found or you do not have access");
		}

		const conditions = [
			eq(tables.deploymentLog.deploymentId, input.deploymentId),
		];

		if (input.level) {
			conditions.push(
				eq(tables.deploymentLog.level, input.level as DeploymentLogLevel),
			);
		}

		const logs = await database
			.select()
			.from(tables.deploymentLog)
			.where(and(...conditions))
			.orderBy(tables.deploymentLog.createdAt)
			.limit(input.limit || 100);

		return {
			deployment: {
				id: deployment.id,
				status: deployment.status,
				commitSha: deployment.commitSha,
				branch: deployment.branch,
			},
			logs: logs.map((l) => ({
				id: l.id,
				level: l.level,
				message: l.message,
				command: l.command,
				createdAt: l.createdAt.toISOString(),
			})),
			total: logs.length,
		};
	}

	async function getAnalytics(input: GetAnalyticsInput) {
		logger.info("MCP tool: get_analytics", { input });

		if (!organizationIds.includes(input.organizationId)) {
			throw new Error(
				"Access denied: You do not have access to this organization",
			);
		}

		const timeThreshold = getTimeThreshold(input.timeRange);

		// Get projects for this org (or specific project)
		const projects = await database.query.project.findMany({
			where: input.projectId
				? { id: input.projectId, organizationId: input.organizationId }
				: { organizationId: input.organizationId },
			columns: { id: true, name: true },
		});

		const projectIds = projects.map((p) => p.id);

		if (projectIds.length === 0) {
			return {
				timeRange: input.timeRange,
				deployments: { total: 0, successful: 0, failed: 0, pending: 0 },
				requests: { total: 0, averageLatency: 0, errorRate: 0 },
				logs: { total: 0, errors: 0, warnings: 0 },
			};
		}

		// Deployment stats
		const [deploymentStats] = await database
			.select({
				total: count(),
				successful: sql<number>`count(*) filter (where ${tables.deployment.status} = 'success')`,
				failed: sql<number>`count(*) filter (where ${tables.deployment.status} = 'failure')`,
				pending: sql<number>`count(*) filter (where ${tables.deployment.status} in ('pending', 'syncing', 'building', 'uploading'))`,
			})
			.from(tables.deployment)
			.where(
				and(
					inArray(tables.deployment.projectId, projectIds),
					gte(tables.deployment.createdAt, timeThreshold),
				),
			);

		// Get deployment IDs for request and log stats
		const deploymentRows = await database
			.select({ id: tables.deployment.id })
			.from(tables.deployment)
			.where(inArray(tables.deployment.projectId, projectIds));
		const deploymentIds = deploymentRows.map((d) => d.id);

		let requestStats = { total: 0, avgWallTime: 0, errorCount: 0 };
		let logStats = { total: 0, errors: 0, warnings: 0 };

		if (deploymentIds.length > 0) {
			// Request stats
			const [reqStats] = await database
				.select({
					total: count(),
					avgWallTime: sql<number>`avg(${tables.requestLog.wallTime})`,
					errorCount: sql<number>`count(*) filter (where ${tables.requestLog.statusCode} >= 400)`,
				})
				.from(tables.requestLog)
				.where(
					and(
						inArray(tables.requestLog.deploymentId, deploymentIds),
						gte(tables.requestLog.timestamp, timeThreshold),
					),
				);
			requestStats = reqStats || requestStats;

			// Live log stats
			const [lStats] = await database
				.select({
					total: count(),
					errors: sql<number>`count(*) filter (where ${tables.liveLog.level} = 'error')`,
					warnings: sql<number>`count(*) filter (where ${tables.liveLog.level} = 'warn')`,
				})
				.from(tables.liveLog)
				.where(
					and(
						inArray(tables.liveLog.deploymentId, deploymentIds),
						gte(tables.liveLog.timestamp, timeThreshold),
					),
				);
			logStats = lStats || logStats;
		}

		return {
			timeRange: input.timeRange,
			projects: projects.map((p) => ({ id: p.id, name: p.name })),
			deployments: {
				total: deploymentStats?.total || 0,
				successful: deploymentStats?.successful || 0,
				failed: deploymentStats?.failed || 0,
				pending: deploymentStats?.pending || 0,
			},
			requests: {
				total: requestStats?.total || 0,
				averageLatency:
					Math.round((requestStats?.avgWallTime || 0) * 100) / 100,
				errorRate:
					requestStats?.total > 0
						? Math.round(
								((requestStats?.errorCount || 0) / requestStats.total) * 100,
							)
						: 0,
			},
			logs: {
				total: logStats?.total || 0,
				errors: logStats?.errors || 0,
				warnings: logStats?.warnings || 0,
			},
		};
	}

	async function getLiveLogs(input: GetLiveLogsInput) {
		logger.info("MCP tool: get_live_logs", { input });

		// Verify project access
		const project = await database.query.project.findFirst({
			where: {
				id: input.projectId,
				organizationId: { in: organizationIds },
			},
		});

		if (!project) {
			throw new Error("Project not found or you do not have access");
		}

		// Get deployments for this project
		const deployments = await database.query.deployment.findMany({
			where: { projectId: input.projectId },
			columns: { id: true },
		});

		const deploymentIds = input.deploymentId
			? [input.deploymentId]
			: deployments.map((d) => d.id);

		if (deploymentIds.length === 0) {
			return { logs: [], total: 0 };
		}

		const timeThreshold = getTimeThreshold(input.timeRange);

		const conditions = [
			inArray(tables.liveLog.deploymentId, deploymentIds),
			gte(tables.liveLog.timestamp, timeThreshold),
		];

		if (input.level) {
			conditions.push(eq(tables.liveLog.level, input.level as LiveLogLevel));
		}

		const logs = await database
			.select()
			.from(tables.liveLog)
			.where(and(...conditions))
			.orderBy(desc(tables.liveLog.timestamp))
			.limit(input.limit || 100);

		return {
			projectId: input.projectId,
			timeRange: input.timeRange,
			logs: logs.map((l) => ({
				id: l.id,
				deploymentId: l.deploymentId,
				level: l.level,
				message: l.message,
				requestUrl: l.requestUrl,
				timestamp: l.timestamp.toISOString(),
			})),
			total: logs.length,
		};
	}

	async function getRequestLogs(input: GetRequestLogsInput) {
		logger.info("MCP tool: get_request_logs", { input });

		// Verify project access
		const project = await database.query.project.findFirst({
			where: {
				id: input.projectId,
				organizationId: { in: organizationIds },
			},
		});

		if (!project) {
			throw new Error("Project not found or you do not have access");
		}

		// Get deployments for this project
		const deployments = await database.query.deployment.findMany({
			where: { projectId: input.projectId },
			columns: { id: true },
		});

		const deploymentIds = input.deploymentId
			? [input.deploymentId]
			: deployments.map((d) => d.id);

		if (deploymentIds.length === 0) {
			return { logs: [], total: 0 };
		}

		const timeThreshold = getTimeThreshold(input.timeRange);

		const logs = await database
			.select()
			.from(tables.requestLog)
			.where(
				and(
					inArray(tables.requestLog.deploymentId, deploymentIds),
					gte(tables.requestLog.timestamp, timeThreshold),
				),
			)
			.orderBy(desc(tables.requestLog.timestamp))
			.limit(input.limit || 100);

		return {
			projectId: input.projectId,
			timeRange: input.timeRange,
			logs: logs.map((l) => ({
				id: l.id,
				deploymentId: l.deploymentId,
				method: l.method,
				path: l.path,
				url: l.url,
				statusCode: l.statusCode,
				clientIp: l.clientIp,
				wallTime: l.wallTime,
				cpuTime: l.cpuTime,
				outcome: l.outcome,
				timestamp: l.timestamp.toISOString(),
			})),
			total: logs.length,
		};
	}

	return {
		listProjects,
		getProjectDetails,
		listDeployments,
		getDeploymentLogs,
		getAnalytics,
		getLiveLogs,
		getRequestLogs,
	};
}
