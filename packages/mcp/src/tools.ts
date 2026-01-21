import { Octokit } from "@octokit/rest";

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
	DeploymentStatus,
	getGitHubToken,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { getMaxBranchLength, sanitizeBranchForUrl } from "@meetploy/shared";

import type {
	ListProjectsInput,
	GetProjectDetailsInput,
	ListDeploymentsInput,
	GetDeploymentLogsInput,
	GetAnalyticsInput,
	GetLiveLogsInput,
	GetRequestLogsInput,
	CreateDeploymentInput,
} from "./tool-definitions.js";
import type {
	db as dbType,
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

		if (!project.repository) {
			throw new Error("Project has no connected repository");
		}

		// Get GitHub token for the user
		const token = await getGitHubToken(userId);
		if (!token) {
			throw new Error("GitHub account not connected");
		}

		const octokit = new Octokit({ auth: token });
		const [owner, repo] = project.repository.fullName.split("/");

		// Resolve ref to commit
		interface ResolvedRef {
			sha: string;
			branch: string;
			message: string | null;
			refType: "sha" | "branch" | "tag" | "url";
		}

		async function resolveRefToCommit(ref: string): Promise<ResolvedRef> {
			// Check if GitHub URL - extract ref from URL
			const urlPatterns = [
				/github\.com\/[^/]+\/[^/]+\/commit\/([a-f0-9]+)/i,
				/github\.com\/[^/]+\/[^/]+\/tree\/(.+?)(?:\/|$)/i,
				/github\.com\/[^/]+\/[^/]+\/releases\/tag\/(.+?)(?:\/|$)/i,
			];

			for (let i = 0; i < urlPatterns.length; i++) {
				const match = ref.match(urlPatterns[i]);
				if (match) {
					const extractedRef = match[1];
					if (i === 0) {
						const result = await resolveRefToCommit(extractedRef);
						return { ...result, refType: "url" };
					} else if (i === 1) {
						try {
							const { data: branchData } = await octokit.rest.repos.getBranch({
								owner,
								repo,
								branch: extractedRef,
							});
							return {
								sha: branchData.commit.sha,
								branch: extractedRef,
								message: branchData.commit.commit.message,
								refType: "url",
							};
						} catch {
							const { data: tagRef } = await octokit.rest.git.getRef({
								owner,
								repo,
								ref: `tags/${extractedRef}`,
							});
							const sha =
								tagRef.object.type === "tag"
									? (
											await octokit.rest.git.getTag({
												owner,
												repo,
												tag_sha: tagRef.object.sha,
											})
										).data.object.sha
									: tagRef.object.sha;
							const { data: commit } = await octokit.rest.repos.getCommit({
								owner,
								repo,
								ref: sha,
							});
							return {
								sha,
								branch: extractedRef,
								message: commit.commit.message,
								refType: "url",
							};
						}
					} else {
						const { data: tagRef } = await octokit.rest.git.getRef({
							owner,
							repo,
							ref: `tags/${extractedRef}`,
						});
						const sha =
							tagRef.object.type === "tag"
								? (
										await octokit.rest.git.getTag({
											owner,
											repo,
											tag_sha: tagRef.object.sha,
										})
									).data.object.sha
								: tagRef.object.sha;
						const { data: commit } = await octokit.rest.repos.getCommit({
							owner,
							repo,
							ref: sha,
						});
						return {
							sha,
							branch: extractedRef,
							message: commit.commit.message,
							refType: "url",
						};
					}
				}
			}

			// Check if full SHA (40 hex chars)
			if (/^[a-f0-9]{40}$/i.test(ref)) {
				const { data: commit } = await octokit.rest.repos.getCommit({
					owner,
					repo,
					ref,
				});
				return {
					sha: ref,
					branch: "manual",
					message: commit.commit.message,
					refType: "sha",
				};
			}

			// Check if short SHA (7-12 hex chars)
			if (/^[a-f0-9]{7,12}$/i.test(ref)) {
				try {
					const { data: commit } = await octokit.rest.repos.getCommit({
						owner,
						repo,
						ref,
					});
					return {
						sha: commit.sha,
						branch: "manual",
						message: commit.commit.message,
						refType: "sha",
					};
				} catch {
					// Not a valid SHA, continue to branch/tag resolution
				}
			}

			// Try as branch first
			try {
				const { data: branchData } = await octokit.rest.repos.getBranch({
					owner,
					repo,
					branch: ref,
				});
				return {
					sha: branchData.commit.sha,
					branch: ref,
					message: branchData.commit.commit.message,
					refType: "branch",
				};
			} catch {
				// Not a branch, try as tag
			}

			// Try as tag
			try {
				const { data: tagRef } = await octokit.rest.git.getRef({
					owner,
					repo,
					ref: `tags/${ref}`,
				});
				const sha =
					tagRef.object.type === "tag"
						? (
								await octokit.rest.git.getTag({
									owner,
									repo,
									tag_sha: tagRef.object.sha,
								})
							).data.object.sha
						: tagRef.object.sha;
				const { data: commit } = await octokit.rest.repos.getCommit({
					owner,
					repo,
					ref: sha,
				});
				return {
					sha,
					branch: ref,
					message: commit.commit.message,
					refType: "tag",
				};
			} catch {
				// Not a tag either
			}

			throw new Error(
				`Could not resolve ref "${ref}". Make sure it's a valid commit SHA, branch name, tag name, or GitHub URL.`,
			);
		}

		const resolvedRef = await resolveRefToCommit(input.ref);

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
						commitMessage: resolvedRef.message || null,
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
					commitMessage: resolvedRef.message || null,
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

	return {
		listProjects,
		getProjectDetails,
		listDeployments,
		getDeploymentLogs,
		getAnalytics,
		getLiveLogs,
		getRequestLogs,
		createDeployment,
	};
}
