import {
	and,
	count,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	notInArray,
	or,
	sql,
	tables,
	ProjectStatus,
	DeploymentStatus,
	MessageStatus,
	OrganizationRole,
	OrganizationStatus,
	RequestLogs,
	type BuildLogLevel,
} from "@meetploy/db";
import { readCountedHours } from "@meetploy/db/counted-requests";
import { logger } from "@meetploy/logger";
import {
	consoleLinesSince,
	fullHour,
	getMaxBranchLength,
	normalizeLogMessage,
	REQUEST_LOGS_OFF_MESSAGE,
	sanitizeBranchForUrl,
} from "@meetploy/shared";
import { getSourceProvider, SourceAuthError } from "@meetploy/source";

import { searchResources as runSearchResources } from "./search.js";

import type {
	ListProjectsInput,
	GetProjectDetailsInput,
	ListDeploymentsInput,
	GetDeploymentLogsInput,
	GetAnalyticsInput,
	GetLiveLogsInput,
	GetRequestLogsInput,
	CreateDeploymentInput,
	SearchResourcesInput,
	ListResourcesInput,
	GetDeploymentDetailsInput,
	ListDomainsInput,
	ListWorkflowExecutionsInput,
	GetQueueStatsInput,
} from "./tool-definitions.js";
import type {
	db as dbType,
	LiveLogLevel,
	WorkflowExecutionStatus,
} from "@meetploy/db";
import type { CountedHour } from "@meetploy/db/counted-requests";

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
	const { userId, organizationIds, db: database } = context;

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
						provider: true,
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
							provider: p.repository.provider,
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
				totalDeployments: deploymentStats.total,
				successfulDeployments: deploymentStats.successful,
				failedDeployments: deploymentStats.failed,
				successRate:
					deploymentStats.total > 0
						? Math.round(
								(deploymentStats.successful / deploymentStats.total) * 100,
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

		const conditions = [eq(tables.buildLog.deploymentId, input.deploymentId)];

		if (input.level) {
			conditions.push(eq(tables.buildLog.level, input.level as BuildLogLevel));
		}

		const logs = await database
			.select()
			.from(tables.buildLog)
			.where(and(...conditions))
			.orderBy(tables.buildLog.id)
			.limit(input.limit || 20);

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
				message: normalizeLogMessage(l.message),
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
			columns: { id: true, name: true, requestLogs: true },
		});
		const requestLogsOff = projects.filter(
			(project) => project.requestLogs === RequestLogs.OFF,
		);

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
			.select({
				id: tables.deployment.id,
				projectId: tables.deployment.projectId,
			})
			.from(tables.deployment)
			.where(inArray(tables.deployment.projectId, projectIds));
		const deploymentIds = deploymentRows.map((d) => d.id);
		const offDeploymentIds = deploymentRows
			.filter((row) =>
				requestLogsOff.some((project) => project.id === row.projectId),
			)
			.map((row) => row.id);

		let requestStats = { total: 0, avgWallTime: 0, errorCount: 0 };
		let logStats = { total: 0, errors: 0, warnings: 0 };

		if (deploymentIds.length > 0) {
			// Request stats
			const [reqStats] = await database
				.select({
					total: count(),
					avgWallTime: sql<number>`avg(${tables.requestLog.wallTime}) filter (where ${notInArray(tables.requestLog.deploymentId, offDeploymentIds)})`,
					errorCount: sql<number>`count(*) filter (where ${tables.requestLog.statusCode} >= 400)`,
				})
				.from(tables.requestLog)
				.where(
					and(
						inArray(tables.requestLog.deploymentId, deploymentIds),
						gte(tables.requestLog.timestamp, timeThreshold),
					),
				);
			requestStats = reqStats;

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
						or(
							gte(tables.liveLog.timestamp, timeThreshold),
							and(
								eq(tables.liveLog.timestamp, fullHour(timeThreshold)),
								isNotNull(tables.liveLog.sequence),
							),
						),
					),
				);
			logStats = lStats;
		}

		// Requests that were only counted. The counters know full hours.
		const counted = await readCountedHours(
			database,
			projectIds,
			fullHour(timeThreshold),
		);
		const sum = (count: (hour: CountedHour) => number) =>
			counted.reduce((total, hour) => total + count(hour), 0);
		const totalRequests =
			Number(requestStats.total) + sum((hour) => hour.requests);
		const requestErrors =
			Number(requestStats.errorCount) +
			sum((hour) => hour.statusClasses["4xx"] + hour.statusClasses["5xx"]);

		return {
			timeRange: input.timeRange,
			projects: projects.map((p) => ({ id: p.id, name: p.name })),
			deployments: {
				total: deploymentStats.total,
				successful: deploymentStats.successful,
				failed: deploymentStats.failed,
				pending: deploymentStats.pending,
			},
			requests: {
				total: totalRequests,
				averageLatency:
					requestLogsOff.length === projects.length
						? null
						: Math.round(requestStats.avgWallTime * 100) / 100,
				errorRate:
					totalRequests > 0
						? Math.round((requestErrors / totalRequests) * 100)
						: 0,
				...(requestLogsOff.length > 0 && {
					requestLogsOff: {
						projects: requestLogsOff.map(({ id, name }) => ({ id, name })),
						message:
							"Request logs are off for these projects. Their requests are only counted per full hour, and averageLatency does not include them.",
					},
				}),
			},
			logs: {
				total: logStats.total,
				errors: logStats.errors,
				warnings: logStats.warnings,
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

		const projectDeploymentIds = deployments.map((d) => d.id);
		if (
			input.deploymentId &&
			!projectDeploymentIds.includes(input.deploymentId)
		) {
			throw new Error("Deployment not found or you do not have access");
		}

		const deploymentIds = input.deploymentId
			? [input.deploymentId]
			: projectDeploymentIds;

		if (deploymentIds.length === 0) {
			return { logs: [], total: 0 };
		}

		const timeThreshold = getTimeThreshold(input.timeRange);

		const conditions = [
			inArray(tables.liveLog.deploymentId, deploymentIds),
			gte(
				tables.liveLog.timestamp,
				consoleLinesSince(timeThreshold, project.requestLogs),
			),
		];

		if (input.level) {
			conditions.push(eq(tables.liveLog.level, input.level as LiveLogLevel));
		}

		const logs = await database
			.select()
			.from(tables.liveLog)
			.where(and(...conditions))
			.orderBy(desc(tables.liveLog.timestamp), desc(tables.liveLog.sequence))
			.limit(input.limit || 20);

		return {
			projectId: input.projectId,
			timeRange: input.timeRange,
			logs: logs.map((l) => ({
				id: l.id,
				deploymentId: l.deploymentId,
				level: l.level,
				message: normalizeLogMessage(l.message),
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

		if (project.requestLogs === RequestLogs.OFF) {
			return {
				projectId: input.projectId,
				timeRange: input.timeRange,
				logs: [],
				total: null,
				message: REQUEST_LOGS_OFF_MESSAGE,
			};
		}

		// Get deployments for this project
		const deployments = await database.query.deployment.findMany({
			where: { projectId: input.projectId },
			columns: { id: true },
		});

		const projectDeploymentIds = deployments.map((d) => d.id);
		if (
			input.deploymentId &&
			!projectDeploymentIds.includes(input.deploymentId)
		) {
			throw new Error("Deployment not found or you do not have access");
		}

		const deploymentIds = input.deploymentId
			? [input.deploymentId]
			: projectDeploymentIds;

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
			.limit(input.limit || 20);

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

	async function createDeployment(input: CreateDeploymentInput) {
		logger.info("MCP tool: create_deployment", { input });

		// Verify project access and get repository info
		const project = await database.query.project.findFirst({
			where: {
				id: input.projectId,
				organizationId: { in: organizationIds },
			},
			with: {
				repository: true,
			},
		});

		if (!project) {
			throw new Error("Project not found or you do not have access");
		}

		const membership = await database.query.userOrganization.findFirst({
			where: { userId, organizationId: project.organizationId },
			columns: { role: true },
		});
		if (!membership || membership.role === OrganizationRole.VIEWER) {
			throw new Error("Viewers cannot deploy projects");
		}

		if (!project.repository) {
			throw new Error("Project has no connected repository");
		}

		let resolvedRef;
		try {
			resolvedRef = await getSourceProvider(project.repository, {
				userId,
			}).resolveRef(input.ref);
		} catch (error) {
			if (error instanceof SourceAuthError) {
				throw new Error("GitHub account not connected");
			}
			throw error;
		}

		// Check if a deployment already exists for this project + commit + branch
		const existingDeployment = await database.query.deployment.findFirst({
			where: {
				projectId: { eq: input.projectId },
				commitSha: { eq: resolvedRef.sha },
				branch: { eq: resolvedRef.branch },
			},
			orderBy: (deployment, { desc }) => [desc(deployment.createdAt)],
		});

		let deployment;
		let isNewDeployment = true;
		let message: string | undefined;

		if (existingDeployment) {
			const inProgressStatuses = [
				DeploymentStatus.PENDING,
				DeploymentStatus.SYNCING,
				DeploymentStatus.BUILDING,
				DeploymentStatus.UPLOADING,
			];

			if (inProgressStatuses.includes(existingDeployment.status)) {
				// Deployment is still in progress - return existing
				deployment = existingDeployment;
				isNewDeployment = false;
				message = `Deployment already in progress (${existingDeployment.status})`;

				logger.info("MCP tool: returning existing in-progress deployment", {
					deploymentId: existingDeployment.id,
					projectId: input.projectId,
					status: existingDeployment.status,
				});
			} else {
				// Deployment completed (success, failure, timeout) - create new one for rebuild
				const shortCommitSha = resolvedRef.sha.substring(0, 7);
				const deploymentUrl = `${project.deploymentUrl}--${shortCommitSha}`;
				const maxBranchLength = getMaxBranchLength(project.deploymentUrl);
				const sanitizedBranch = sanitizeBranchForUrl(
					resolvedRef.branch,
					maxBranchLength,
				);

				const [newDeployment] = await database
					.insert(tables.deployment)
					.values({
						projectId: input.projectId,
						commitSha: resolvedRef.sha,
						commitMessage: resolvedRef.message ?? null,
						branch: resolvedRef.branch,
						sanitizedBranch,
						status: DeploymentStatus.PENDING,
						url: deploymentUrl,
						startedAt: new Date(),
					})
					.returning();

				deployment = newDeployment;
				message = "Triggered rebuild for existing commit";

				logger.info("MCP tool: created new deployment for rebuild", {
					deploymentId: deployment.id,
					projectId: input.projectId,
					previousDeploymentId: existingDeployment.id,
					previousStatus: existingDeployment.status,
					inputRef: input.ref,
					resolvedSha: resolvedRef.sha,
				});
			}
		} else {
			// No existing deployment - create new one
			const shortCommitSha = resolvedRef.sha.substring(0, 7);
			const deploymentUrl = `${project.deploymentUrl}--${shortCommitSha}`;
			const maxBranchLength = getMaxBranchLength(project.deploymentUrl);
			const sanitizedBranch = sanitizeBranchForUrl(
				resolvedRef.branch,
				maxBranchLength,
			);

			const [newDeployment] = await database
				.insert(tables.deployment)
				.values({
					projectId: input.projectId,
					commitSha: resolvedRef.sha,
					commitMessage: resolvedRef.message ?? null,
					branch: resolvedRef.branch,
					sanitizedBranch,
					status: DeploymentStatus.PENDING,
					url: deploymentUrl,
					startedAt: new Date(),
				})
				.returning();

			deployment = newDeployment;

			logger.info("MCP tool: deployment created", {
				deploymentId: deployment.id,
				projectId: input.projectId,
				inputRef: input.ref,
				resolvedSha: resolvedRef.sha,
				refType: resolvedRef.refType,
			});
		}

		return {
			success: true,
			deployment: {
				id: deployment.id,
				commitSha: deployment.commitSha,
				branch: deployment.branch,
				commitMessage: deployment.commitMessage,
				status: deployment.status,
				url: deployment.url,
			},
			resolvedFrom: {
				inputRef: input.ref,
				refType: resolvedRef.refType,
			},
			isNewDeployment,
			message,
		};
	}

	async function searchResources(input: SearchResourcesInput) {
		logger.info("MCP tool: search_resources", { input });

		if (
			input.organizationId &&
			!organizationIds.includes(input.organizationId)
		) {
			throw new Error(
				"Access denied: You do not have access to this organization",
			);
		}

		const results = await runSearchResources({
			db: database,
			query: input.query,
			organizationIds,
			organizationId: input.organizationId,
		});

		return { results, total: results.length };
	}

	async function listOrganizations() {
		logger.info("MCP tool: list_organizations");

		const memberships = await database.query.userOrganization.findMany({
			where: { userId, organizationId: { in: organizationIds } },
			with: { organization: true },
		});

		const organizations = memberships
			.filter(
				(membership) =>
					membership.organization &&
					membership.organization.status !== OrganizationStatus.DELETED,
			)
			.map((membership) => ({
				id: membership.organization!.id,
				name: membership.organization!.name,
				plan: membership.organization!.plan,
				status: membership.organization!.status,
				role: membership.role,
				createdAt: membership.organization!.createdAt.toISOString(),
			}));

		return { organizations, total: organizations.length };
	}

	async function listResources(input: ListResourcesInput) {
		logger.info("MCP tool: list_resources", { input });

		if (!organizationIds.includes(input.organizationId)) {
			throw new Error(
				"Access denied: You do not have access to this organization",
			);
		}

		const where = { organizationId: input.organizationId };
		const withBindings = {
			bindings: {
				columns: { bindingName: true, projectId: true },
				with: { project: { columns: { id: true, name: true } } },
			},
		} as const;
		const orderBy = { name: "asc" } as const;

		interface ResourceRow {
			id: string;
			name: string;
			createdAt: Date;
			bindings: {
				bindingName: string;
				projectId: string;
				project: { id: string; name: string } | null;
			}[];
			settings: Record<string, string | number | null>;
		}

		async function loadRows(): Promise<ResourceRow[]> {
			switch (input.kind) {
				case "database":
					return (
						await database.query.database.findMany({
							where,
							with: withBindings,
							orderBy,
						})
					).map((row) => ({ ...row, settings: { region: row.region } }));
				case "queue":
					return (
						await database.query.queue.findMany({
							where,
							with: withBindings,
							orderBy,
						})
					).map((row) => ({
						...row,
						settings: {
							maxAttempts: row.maxAttempts,
							visibilityTimeoutSeconds: row.visibilityTimeoutSeconds,
						},
					}));
				case "workflow":
					return (
						await database.query.workflow.findMany({
							where,
							with: withBindings,
							orderBy,
						})
					).map((row) => ({
						...row,
						settings: {
							timeoutS: row.timeoutS,
							stepTimeoutS: row.stepTimeoutS,
						},
					}));
				case "cache":
					return (
						await database.query.cache.findMany({
							where,
							with: withBindings,
							orderBy,
						})
					).map((row) => ({ ...row, settings: {} }));
				case "state":
					return (
						await database.query.state.findMany({
							where,
							with: withBindings,
							orderBy,
						})
					).map((row) => ({ ...row, settings: {} }));
				case "file_storage":
					return (
						await database.query.fileStorage.findMany({
							where,
							with: withBindings,
							orderBy,
						})
					).map((row) => ({ ...row, settings: {} }));
			}
		}

		const rows = await loadRows();

		const resources = rows
			.filter(
				(row) =>
					!input.projectId ||
					row.bindings.some((binding) => binding.projectId === input.projectId),
			)
			.map((row) => ({
				id: row.id,
				name: row.name,
				kind: input.kind,
				...row.settings,
				bindings: row.bindings.map((binding) => ({
					bindingName: binding.bindingName,
					projectId: binding.projectId,
					projectName: binding.project?.name ?? null,
				})),
				createdAt: row.createdAt.toISOString(),
			}));

		return { resources, total: resources.length };
	}

	async function getDeploymentDetails(input: GetDeploymentDetailsInput) {
		logger.info("MCP tool: get_deployment_details", { input });

		const deployment = await database.query.deployment.findFirst({
			where: {
				id: input.deploymentId,
				project: { organizationId: { in: organizationIds } },
			},
			with: {
				project: {
					columns: {
						id: true,
						name: true,
						organizationId: true,
						deploymentUrl: true,
					},
				},
			},
		});

		if (!deployment) {
			throw new Error("Deployment not found or you do not have access");
		}

		const durationMs =
			deployment.startedAt && deployment.completedAt
				? deployment.completedAt.getTime() - deployment.startedAt.getTime()
				: null;

		return {
			deployment: {
				id: deployment.id,
				status: deployment.status,
				commitSha: deployment.commitSha,
				commitMessage: deployment.commitMessage,
				branch: deployment.branch,
				prNumber: deployment.prNumber,
				url: deployment.url,
				errorMessage: deployment.errorMessage,
				filesProcessed: deployment.filesProcessed,
				uploadedFiles: deployment.uploadedFiles,
				uploadDirSize: deployment.uploadDirSize,
				clearCache: deployment.clearCache,
				skewProtection: deployment.skewProtection,
				createdAt: deployment.createdAt.toISOString(),
				startedAt: deployment.startedAt?.toISOString() ?? null,
				completedAt: deployment.completedAt?.toISOString() ?? null,
				durationMs,
			},
			project: deployment.project,
		};
	}

	async function listDomains(input: ListDomainsInput) {
		logger.info("MCP tool: list_domains", { input });

		if (!organizationIds.includes(input.organizationId)) {
			throw new Error(
				"Access denied: You do not have access to this organization",
			);
		}

		const [organizationDomains, customDomains] = await Promise.all([
			input.projectId
				? Promise.resolve([])
				: database.query.organizationDomain.findMany({
						where: { organizationId: input.organizationId },
						orderBy: { domain: "asc" },
					}),
			database.query.customDomain.findMany({
				where: {
					...(input.projectId ? { projectId: input.projectId } : {}),
					project: {
						organizationId: input.organizationId,
						status: { ne: ProjectStatus.DELETED },
					},
				},
				with: { project: { columns: { id: true, name: true } } },
				orderBy: { domain: "asc" },
			}),
		]);

		return {
			organizationDomains: organizationDomains.map((domain) => ({
				id: domain.id,
				domain: domain.domain,
				verificationStatus: domain.verificationStatus,
				dnsManagementMode: domain.dnsManagementMode,
				nsVerified: domain.nsVerified,
				verifiedAt: domain.verifiedAt?.toISOString() ?? null,
				createdAt: domain.createdAt.toISOString(),
			})),
			customDomains: customDomains.map((domain) => ({
				id: domain.id,
				domain: domain.domain,
				projectId: domain.projectId,
				projectName: domain.project?.name ?? null,
				branch: domain.branch,
				redirectTo: domain.redirectTo,
				verified: domain.verified,
				verifiedAt: domain.verifiedAt?.toISOString() ?? null,
				createdAt: domain.createdAt.toISOString(),
			})),
		};
	}

	async function listWorkflowExecutions(input: ListWorkflowExecutionsInput) {
		logger.info("MCP tool: list_workflow_executions", { input });

		const workflow = await database.query.workflow.findFirst({
			where: {
				id: input.workflowId,
				organizationId: { in: organizationIds },
			},
		});

		if (!workflow) {
			throw new Error("Workflow not found or you do not have access");
		}

		const executions = await database.query.workflowExecution.findMany({
			where: {
				workflowId: workflow.id,
				...(input.status
					? { status: input.status as WorkflowExecutionStatus }
					: {}),
			},
			columns: {
				id: true,
				status: true,
				sourceProjectId: true,
				sourceDeploymentId: true,
				traceId: true,
				errorMessage: true,
				createdAt: true,
				startedAt: true,
				completedAt: true,
			},
			orderBy: { createdAt: "desc", id: "desc" },
			limit: Math.min(input.limit ?? 10, 50),
		});

		return {
			workflow: { id: workflow.id, name: workflow.name },
			executions: executions.map((execution) => ({
				...execution,
				createdAt: execution.createdAt.toISOString(),
				startedAt: execution.startedAt?.toISOString() ?? null,
				completedAt: execution.completedAt?.toISOString() ?? null,
			})),
			total: executions.length,
		};
	}

	async function getQueueStats(input: GetQueueStatsInput) {
		logger.info("MCP tool: get_queue_stats", { input });

		const queue = await database.query.queue.findFirst({
			where: {
				id: input.queueId,
				organizationId: { in: organizationIds },
			},
			with: {
				bindings: {
					columns: { bindingName: true, projectId: true },
					with: { project: { columns: { name: true } } },
				},
			},
		});

		if (!queue) {
			throw new Error("Queue not found or you do not have access");
		}

		const counts = await database
			.select({
				status: tables.queueMessage.status,
				count: count(),
			})
			.from(tables.queueMessage)
			.where(eq(tables.queueMessage.queueId, queue.id))
			.groupBy(tables.queueMessage.status);

		const messages = Object.fromEntries(
			Object.values(MessageStatus).map((status) => [status, 0]),
		) as Record<MessageStatus, number>;
		for (const row of counts) {
			messages[row.status] = Number(row.count);
		}

		return {
			queue: {
				id: queue.id,
				name: queue.name,
				maxAttempts: queue.maxAttempts,
				visibilityTimeoutSeconds: queue.visibilityTimeoutSeconds,
				bindings: queue.bindings.map((binding) => ({
					bindingName: binding.bindingName,
					projectId: binding.projectId,
					projectName: binding.project?.name ?? null,
				})),
			},
			messages,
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
		createDeployment,
		searchResources,
		listOrganizations,
		listResources,
		getDeploymentDetails,
		listDomains,
		listWorkflowExecutions,
		getQueueStats,
	};
}
