import crypto from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { addLogEntry } from "@/utils/add-log-entry.js";
import { deriveNextServerActionsEncryptionKey } from "@/utils/next-encryption-key.js";

import { renewLock } from "@meetploy/db";
import {
	and,
	BuildLogLevel,
	db,
	DeploymentStatus,
	ensureDatabasePlacement,
	eq,
	getGitHubAppInstallationToken,
	getGitHubToken,
	inArray,
	ProjectKind,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	constructPloyUrls,
	GITHUB_AUTH_ERROR_MESSAGE,
	isGitHubAuthError,
	substituteEnvVars,
} from "@meetploy/shared";

import { initializeAuthSchema } from "./auth-schema.js";
import { cleanupDynamicBuildDirectory } from "./build.js";
import {
	collectMigrationChecksums,
	runProjectDbMigrations,
} from "./db-migrations.js";
import {
	findPendingDeployments,
	IN_PROGRESS_STATUSES,
	isNextDeployment,
} from "./deployment-queue.js";
import { deploymentDeadline } from "./deployment-timeout.js";
import { usesSandbox, branchBuildLockKey } from "./executor/config.js";
import {
	executeBuild,
	disposeBuildArtifacts,
	cancelBuild,
	isPlatformInterruption,
} from "./executor/sandbox.js";
import {
	createGitHubDeployment,
	createOctokit,
	getDeploymentEnvironmentUrl,
	updateAggregatedCommitStatus,
	updateConsolidatedPrCommentForCommit,
	updateGitHubDeploymentStatus,
} from "./github-status.js";
import {
	BUILDER_RESTART_REASON,
	BUILDER_SHUTDOWN_MESSAGE,
	redeployedMessage,
	tryRedeployInterrupted,
} from "./interrupted-deployments.js";
import {
	acquireLock,
	getProjectBuildLockKey,
	isShutdownRequested,
	releaseLock,
	runningDeployments,
} from "./lock-manager.js";
import {
	migrationExecutor,
	requestDeploymentMigration,
	waitForDeploymentMigration,
} from "./migration-runs.js";
import {
	getWorkflowName,
	getWorkflowStepTimeout,
	getWorkflowTimeout,
	mapKindToProjectKind,
	normalizePloyConfig,
} from "./ploy-config.js";
import { uploadToS3 } from "./upload.js";

import type { Semaphore } from "./lock-manager.js";

export interface DeploymentJob {
	repositoryId: string;
	commitSha: string;
	deploymentId: string;
	commits?: any[];
}

export { IN_PROGRESS_STATUSES } from "./deployment-queue.js";

// Replaces raw GitHub 401s ("Bad credentials") with an actionable message so
// the dashboard can offer a reconnect action. The raw error stays in the logs.
function toDeploymentErrorMessage(message: string): string {
	return isGitHubAuthError(message) ? GITHUB_AUTH_ERROR_MESSAGE : message;
}

// Thrown to abort a deployment job when the deployment has been canceled.
export class DeploymentCancelledError extends Error {
	public constructor(deploymentId: string) {
		super(`Deployment ${deploymentId} was canceled`);
		this.name = "DeploymentCancelledError";
	}
}

export async function isDeploymentCancelled(
	deploymentId: string,
): Promise<boolean> {
	const [deployment] = await db
		.select({ status: tables.deployment.status })
		.from(tables.deployment)
		.where(eq(tables.deployment.id, deploymentId))
		.limit(1);

	return deployment?.status === DeploymentStatus.CANCELED;
}

// Cancellation checkpoint: aborts the job if the deployment was canceled.
async function throwIfCancelled(deploymentId: string): Promise<void> {
	const owner = runningDeployments.get(deploymentId);
	if (owner?.shutdownRequested) {
		throw new Error("Builder is shutting down");
	}
	if (owner?.leaseLost) {
		throw new Error("Deployment ownership lost");
	}
	if (owner) {
		for (const [key, token] of [
			[owner.lockKey, owner.lockOwner],
			[owner.buildLockKey, owner.buildLockOwner],
			[owner.finalizationLockKey, owner.finalizationLockOwner],
		]) {
			if (key && token && !(await renewLock(key, token))) {
				throw new Error("Deployment ownership lost");
			}
		}
	}

	const record = await db.query.deployment.findFirst({
		where: { id: { eq: deploymentId } },
		columns: { status: true, startedAt: true },
	});
	if (record?.status === DeploymentStatus.CANCELED) {
		throw new DeploymentCancelledError(deploymentId);
	}
	if (!record || !IN_PROGRESS_STATUSES.includes(record.status)) {
		throw new Error("Deployment is no longer active");
	}
	if (record.startedAt && Date.now() >= deploymentDeadline(record.startedAt)) {
		throw new Error("Deployment timed out");
	}
}

interface BindingRecord {
	id: string;
	bindingName: string;
}

interface DesiredBinding {
	bindingName: string;
	targetId: string;
}

async function syncBindings(
	deploymentId: string,
	projectId: string,
	bindingType: string,
	existingBindings: BindingRecord[],
	desiredBindings: DesiredBinding[],
	getExistingTargetId: (binding: BindingRecord) => string,
	createBinding: (bindingName: string, targetId: string) => Promise<void>,
	updateBinding: (
		bindingId: string,
		bindingName: string,
		targetId: string,
	) => Promise<void>,
	deleteBinding: (bindingId: string) => Promise<void>,
): Promise<void> {
	const desiredBindingsByName = new Map(
		desiredBindings.map((binding) => [binding.bindingName, binding]),
	);

	for (const desiredBinding of desiredBindings) {
		const existingBinding = existingBindings.find(
			(binding) => binding.bindingName === desiredBinding.bindingName,
		);

		if (!existingBinding) {
			await createBinding(desiredBinding.bindingName, desiredBinding.targetId);
			logger.info(`Created ${bindingType} from ploy.yaml`, {
				projectId,
				bindingName: desiredBinding.bindingName,
				targetId: desiredBinding.targetId,
			});
			continue;
		}

		if (getExistingTargetId(existingBinding) !== desiredBinding.targetId) {
			await updateBinding(
				existingBinding.id,
				desiredBinding.bindingName,
				desiredBinding.targetId,
			);
			logger.info(`Updated ${bindingType} from ploy.yaml`, {
				projectId,
				bindingName: desiredBinding.bindingName,
				targetId: desiredBinding.targetId,
			});
		}
	}

	for (const existingBinding of existingBindings) {
		if (desiredBindingsByName.has(existingBinding.bindingName)) {
			continue;
		}

		await deleteBinding(existingBinding.id);

		logger.info(`Deleted ${bindingType} removed from ploy.yaml`, {
			projectId,
			bindingName: existingBinding.bindingName,
		});

		addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Deleted ${bindingType} removed from ploy.yaml: ${existingBinding.bindingName}`,
		);
	}
}

async function performDeployment(
	repositoryId: string,
	deploymentId: string,
	projectId: string,
	projectKind: "static" | "dynamic",
	isProduction: boolean,
	commitSha: string,
): Promise<{ uploadedFiles: number; baseUrl: string }> {
	logger.info("Starting deployment", { repositoryId, commitSha });

	// Fetch repository info to get GitHub token
	const [repository] = await db
		.select()
		.from(tables.repository)
		.where(eq(tables.repository.id, repositoryId))
		.limit(1);

	if (!repository) {
		throw new Error(`Repository not found: ${repositoryId}`);
	}

	// Get GitHub token for the user
	const token = await getGitHubToken(repository.userId);
	if (!token) {
		throw new Error(GITHUB_AUTH_ERROR_MESSAGE);
	}

	// Fetch the project to get the base path, base directories, and monorepo flag
	const project = await db.query.project.findFirst({
		where: {
			id: {
				eq: projectId,
			},
		},
	});

	if (!project) {
		throw new Error(`Project not found: ${projectId}`);
	}

	// A project with `ployConfigPath` builds from exactly that ploy.yaml; its
	// base directory setting only applies when the config doesn't set the app
	// directory itself (see resolveBuildPloyConfig). Such a project was
	// discovered as one of N ploy.yaml files in a monorepo, so force monorepo
	// install behavior (install at the repo root so workspace dependencies
	// resolve), regardless of the legacy DB column value or the
	// workspace-indicator detection.
	const ployConfigPath = project.ployConfigPath ?? undefined;
	const basePath = project.base ?? undefined;
	const isMonorepo = project.monorepo || Boolean(ployConfigPath);
	const baseDirectory = project.baseDirectory ?? undefined;
	const installBase = project.installBase ?? undefined;
	const buildCommandInInstallBase = project.buildCommandInInstallBase ?? false;

	// Get build settings from database (ploy.yaml will override these during build)
	const customBuildCommand = project.buildCommand ?? undefined;
	const customOutDir = project.outputDirectory ?? undefined;

	// Fetch environment variables for the project
	const environmentVariablesRecords =
		await db.query.environmentVariable.findMany({
			where: {
				projectId: {
					eq: projectId,
				},
			},
		});

	const userEnvironmentVariables = environmentVariablesRecords.reduce<
		Record<string, string>
	>((acc, variable) => {
		acc[variable.key] = variable.value;
		return acc;
	}, {});

	// Fetch deployment info to enrich with PLOY URLs
	const deployment = await db.query.deployment.findFirst({
		where: {
			id: {
				eq: deploymentId,
			},
		},
	});

	if (!deployment) {
		throw new Error(`Deployment not found: ${deploymentId}`);
	}

	// Check for custom domain
	const customDomainRecord = await db.query.customDomain.findFirst({
		where: {
			projectId: {
				eq: projectId,
			},
			branch: {
				eq: deployment.branch,
			},
			verified: {
				eq: true,
			},
		},
	});

	// Construct PLOY URLs
	const customDomainSuffix = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me";
	const ployUrls = constructPloyUrls(
		project.deploymentUrl,
		deployment.commitSha,
		deployment.branch,
		customDomainSuffix,
		customDomainRecord?.domain,
	);

	// Substitute $PLOY_* variables in user environment variables and add PLOY URLs
	const substitutedEnvVars = substituteEnvVars(
		userEnvironmentVariables,
		ployUrls,
	);
	const environmentVariables = {
		// Pin a stable per-project Next.js Server Actions encryption key so it
		// stays identical across builds. Placed first so a user-provided project
		// env var still takes precedence.
		NEXT_SERVER_ACTIONS_ENCRYPTION_KEY:
			deriveNextServerActionsEncryptionKey(projectId),
		...substitutedEnvVars,
		PLOY_URL: ployUrls.url,
		PLOY_SHA_URL: ployUrls.shaUrl,
		PLOY_BRANCH_URL: ployUrls.branchUrl,
		PLOY_LIVE_URL: ployUrls.liveUrl,
		PLOY_BRANCH: ployUrls.branch,
		PLOY_COMMIT: ployUrls.commit,
		PLOY_DEPLOYMENT_ID: deploymentId,
	};

	logger.info("Fetched environment variables for deployment", {
		projectId,
		count: Object.keys(userEnvironmentVariables).length,
		ployUrlsAdded: 6,
	});

	logger.info(`Starting build`, {
		repositoryId,
		commitSha,
		projectKind,
		customBuildCommand,
		customOutDir,
		basePath,
		ployConfigPath,
		isMonorepo,
	});

	const buildResult = await executeBuild(
		repositoryId,
		deploymentId,
		commitSha,
		environmentVariables,
		projectKind,
		customBuildCommand,
		customOutDir,
		basePath,
		isMonorepo,
		baseDirectory,
		installBase,
		buildCommandInInstallBase,
		projectId,
		ployConfigPath,
	);

	if (!buildResult.success) {
		await db
			.update(tables.deployment)
			.set({
				status: DeploymentStatus.FAILURE,
				errorMessage: buildResult.error,
				completedAt: new Date(),
			})
			.where(
				and(
					eq(tables.deployment.id, deploymentId),
					inArray(tables.deployment.status, [
						DeploymentStatus.PENDING,
						DeploymentStatus.SYNCING,
						DeploymentStatus.BUILDING,
						DeploymentStatus.UPLOADING,
					]),
				),
			);

		throw new Error(`Build failed: ${String(buildResult.error)}`);
	}

	// Abort before any post-build side effects (binding sync, DB migrations,
	// upload) if the deployment was canceled during the build.
	await throwIfCancelled(deploymentId);

	const owner = runningDeployments.get(deploymentId);
	if (
		owner &&
		(!(await renewLock(owner.lockKey, owner.lockOwner)) ||
			(owner.buildLockKey &&
				owner.buildLockOwner &&
				!(await renewLock(owner.buildLockKey, owner.buildLockOwner))))
	) {
		throw new Error("Deployment ownership lost");
	}
	let finalizationOwner: string | null = null;
	const finalizationKey = getProjectBuildLockKey(projectId);
	if (usesSandbox(project.organizationId)) {
		const deadline = deploymentDeadline(
			deployment.startedAt ?? deployment.createdAt,
		);
		while (!(finalizationOwner = await acquireLock(finalizationKey))) {
			await throwIfCancelled(deploymentId);
			if (Date.now() >= deadline) {
				throw new Error("Deployment finalization timed out");
			}
			await sleep(500);
		}
		if (owner) {
			owner.finalizationLockOwner = finalizationOwner;
			owner.finalizationLockKey = finalizationKey;
		}
	}
	try {
		await throwIfCancelled(deploymentId);
		// Process ploy.yaml config after successful build
		const ployConfig = normalizePloyConfig(buildResult.ployConfig);
		let effectiveProjectKind = projectKind;

		logger.info("Extracted ployConfig from build result", {
			projectId,
			deploymentId,
			hasPloyConfig: ployConfig !== null && ployConfig !== undefined,
			ployConfigKeys: ployConfig ? Object.keys(ployConfig) : [],
		});

		if (ployConfig) {
			const bindingSummary = [
				ployConfig.db ? `db(${Object.keys(ployConfig.db).join(",")})` : null,
				ployConfig.queue
					? `queue(${Object.keys(ployConfig.queue).join(",")})`
					: null,
				ployConfig.workflow
					? `workflow(${Object.keys(ployConfig.workflow).join(",")})`
					: null,
				ployConfig.timer
					? `timer(${Object.keys(ployConfig.timer).join(",")})`
					: null,
				ployConfig.cron
					? `cron(${Object.keys(ployConfig.cron).join(",")})`
					: null,
				ployConfig.cache
					? `cache(${Object.keys(ployConfig.cache).join(",")})`
					: null,
				ployConfig.state
					? `state(${Object.keys(ployConfig.state).join(",")})`
					: null,
				ployConfig.fs ? `fs(${Object.keys(ployConfig.fs).join(",")})` : null,
				ployConfig.auth ? `auth(${ployConfig.auth.binding})` : null,
			]
				.filter(Boolean)
				.join(", ");

			logger.info("Processing ploy.yaml bindings", {
				projectId,
				hasDb: !!ployConfig.db,
				hasQueue: !!ployConfig.queue,
				hasWorkflow: !!ployConfig.workflow,
				hasTimer: !!ployConfig.timer,
				hasCron: !!ployConfig.cron,
				hasCache: !!ployConfig.cache,
				hasState: !!ployConfig.state,
				hasFs: !!ployConfig.fs,
				hasAuth: !!ployConfig.auth,
			});

			addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				bindingSummary
					? `Processing bindings from ploy.yaml: ${bindingSummary}`
					: "ploy.yaml found but no bindings declared",
			);
			// Update project kind based on ploy.yaml if specified
			if (ployConfig.kind) {
				const newProjectKind = mapKindToProjectKind(ployConfig.kind);
				effectiveProjectKind =
					newProjectKind === ProjectKind.DYNAMIC ? "dynamic" : "static";
				logger.info("Updated project kind from ploy.yaml", {
					originalKind: projectKind,
					newKind: effectiveProjectKind,
				});

				// Update the project kind in the database
				await db
					.update(tables.project)
					.set({
						kind: newProjectKind,
					})
					.where(eq(tables.project.id, projectId));
			}

			// Update build command in database if specified in ploy.yaml
			if (ployConfig.build) {
				await db
					.update(tables.project)
					.set({
						buildCommand: ployConfig.build,
					})
					.where(eq(tables.project.id, projectId));
			}

			// Mirror ploy.yaml `base` into the project for legacy projects. Skipped
			// for projects with a ployConfigPath, which resolve their app directory
			// from the file itself, and for configs using `extends`: an inherited
			// base would point the next build at the parent config instead.
			const usesExtends = (buildResult.ployConfigChain?.length ?? 0) > 1;
			if (ployConfig.base && !project.ployConfigPath && !usesExtends) {
				await db
					.update(tables.project)
					.set({
						base: ployConfig.base,
						baseDirectory: ployConfig.base,
					})
					.where(eq(tables.project.id, projectId));
			}

			// Update AI binding flag in database if specified in ploy.yaml
			if (ployConfig.ai !== undefined) {
				await db
					.update(tables.project)
					.set({
						ai: ployConfig.ai,
					})
					.where(eq(tables.project.id, projectId));

				logger.info("Updated AI binding flag from ploy.yaml", {
					projectId,
					ai: ployConfig.ai,
				});
			}

			// Update log level in database if specified in ploy.yaml
			if (ployConfig.log_level !== undefined) {
				await db
					.update(tables.project)
					.set({
						logLevel: ployConfig.log_level,
					})
					.where(eq(tables.project.id, projectId));

				logger.info("Updated log level from ploy.yaml", {
					projectId,
					logLevel: ployConfig.log_level,
				});
			}

			// Process database bindings from ploy.yaml
			const desiredDatabaseBindings: DesiredBinding[] = [];
			if (ployConfig.db) {
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Creating database bindings: ${Object.entries(ployConfig.db)
						.map(([k, v]) => `${k} -> ${v}`)
						.join(", ")}`,
				);
				logger.info("Processing database bindings from ploy.yaml", {
					bindings: Object.keys(ployConfig.db),
				});

				for (const [bindingName, dbName] of Object.entries(ployConfig.db)) {
					// Find or create the database in the organization
					let database = await db.query.database.findFirst({
						where: {
							organizationId: { eq: project.organizationId },
							name: { eq: dbName },
						},
					});

					if (!database) {
						// Auto-create the database
						const [newDatabase] = await db
							.insert(tables.database)
							.values({
								name: dbName,
								organizationId: project.organizationId,
								region: "us-central1",
							})
							.returning();

						database = newDatabase;
						logger.info("Auto-created database from ploy.yaml", {
							databaseId: database.id,
							name: dbName,
							organizationId: project.organizationId,
						});
					}

					await ensureDatabasePlacement({
						databaseId: database.id,
					});

					desiredDatabaseBindings.push({
						bindingName,
						targetId: database.id,
					});
				}
			}

			// Process queue bindings from ploy.yaml
			const desiredQueueBindings: DesiredBinding[] = [];
			if (ployConfig.queue) {
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Creating queue bindings: ${Object.entries(ployConfig.queue)
						.map(([k, v]) => `${k} -> ${v}`)
						.join(", ")}`,
				);
				logger.info("Processing queue bindings from ploy.yaml", {
					bindings: Object.keys(ployConfig.queue),
				});

				for (const [bindingName, queueName] of Object.entries(
					ployConfig.queue,
				)) {
					// Find or create the queue in the organization
					let queue = await db.query.queue.findFirst({
						where: {
							organizationId: { eq: project.organizationId },
							name: { eq: queueName },
						},
					});

					if (!queue) {
						// Auto-create the queue
						const [newQueue] = await db
							.insert(tables.queue)
							.values({
								name: queueName,
								organizationId: project.organizationId,
							})
							.returning();

						queue = newQueue;
						logger.info("Auto-created queue from ploy.yaml", {
							queueId: queue.id,
							name: queueName,
							organizationId: project.organizationId,
						});
					}

					desiredQueueBindings.push({
						bindingName,
						targetId: queue.id,
					});
				}
			}

			await syncBindings(
				deploymentId,
				projectId,
				"queue binding",
				await db.query.projectQueueBinding.findMany({
					where: {
						projectId: { eq: projectId },
					},
				}),
				desiredQueueBindings,
				(binding) =>
					(binding as typeof tables.projectQueueBinding.$inferSelect).queueId,
				async (bindingName, targetId) => {
					await db.insert(tables.projectQueueBinding).values({
						projectId,
						queueId: targetId,
						bindingName,
					});
				},
				async (bindingId, _bindingName, targetId) => {
					await db
						.update(tables.projectQueueBinding)
						.set({ queueId: targetId })
						.where(eq(tables.projectQueueBinding.id, bindingId));
				},
				async (bindingId) => {
					await db
						.delete(tables.projectQueueBinding)
						.where(eq(tables.projectQueueBinding.id, bindingId));
				},
			);

			// Process workflow bindings from ploy.yaml
			const desiredWorkflowBindings: DesiredBinding[] = [];
			if (ployConfig.workflow) {
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Creating workflow bindings: ${Object.entries(ployConfig.workflow)
						.map(([k, v]) => `${k} -> ${v}`)
						.join(", ")}`,
				);
				logger.info("Processing workflow bindings from ploy.yaml", {
					bindings: Object.keys(ployConfig.workflow),
				});

				for (const [bindingName, workflowValue] of Object.entries(
					ployConfig.workflow,
				)) {
					const workflowName = getWorkflowName(workflowValue);
					const timeoutS = getWorkflowTimeout(workflowValue) ?? null;
					const stepTimeoutS = getWorkflowStepTimeout(workflowValue) ?? null;

					// Find or create the workflow in the organization
					let workflow = await db.query.workflow.findFirst({
						where: {
							organizationId: { eq: project.organizationId },
							name: { eq: workflowName },
						},
					});

					if (!workflow) {
						// Auto-create the workflow
						const [newWorkflow] = await db
							.insert(tables.workflow)
							.values({
								name: workflowName,
								organizationId: project.organizationId,
								timeoutS,
								stepTimeoutS,
							})
							.returning();

						workflow = newWorkflow;
						logger.info("Auto-created workflow from ploy.yaml", {
							workflowId: workflow.id,
							name: workflowName,
							organizationId: project.organizationId,
							timeoutS,
							stepTimeoutS,
						});
					} else {
						// Sync timeout settings from ploy.yaml on every deploy
						await db
							.update(tables.workflow)
							.set({ timeoutS, stepTimeoutS })
							.where(eq(tables.workflow.id, workflow.id));
					}

					desiredWorkflowBindings.push({
						bindingName,
						targetId: workflow.id,
					});
				}
			}

			await syncBindings(
				deploymentId,
				projectId,
				"workflow binding",
				await db.query.projectWorkflowBinding.findMany({
					where: {
						projectId: { eq: projectId },
					},
				}),
				desiredWorkflowBindings,
				(binding) =>
					(binding as typeof tables.projectWorkflowBinding.$inferSelect)
						.workflowId,
				async (bindingName, targetId) => {
					await db.insert(tables.projectWorkflowBinding).values({
						projectId,
						workflowId: targetId,
						bindingName,
					});
				},
				async (bindingId, _bindingName, targetId) => {
					await db
						.update(tables.projectWorkflowBinding)
						.set({ workflowId: targetId })
						.where(eq(tables.projectWorkflowBinding.id, bindingId));
				},
				async (bindingId) => {
					await db
						.delete(tables.projectWorkflowBinding)
						.where(eq(tables.projectWorkflowBinding.id, bindingId));
				},
			);

			// Process timer bindings from ploy.yaml
			const desiredTimerBindings: DesiredBinding[] = [];
			if (ployConfig.timer) {
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Creating timer bindings: ${Object.entries(ployConfig.timer)
						.map(([k, v]) => `${k} -> ${v}`)
						.join(", ")}`,
				);
				logger.info("Processing timer bindings from ploy.yaml", {
					bindings: Object.keys(ployConfig.timer),
				});

				for (const [bindingName, timerName] of Object.entries(
					ployConfig.timer,
				)) {
					// Find or create the timer in the organization
					let timerRecord = await db.query.timer.findFirst({
						where: {
							organizationId: { eq: project.organizationId },
							name: { eq: timerName },
						},
					});

					if (!timerRecord) {
						// Auto-create the timer
						const [newTimer] = await db
							.insert(tables.timer)
							.values({
								name: timerName,
								organizationId: project.organizationId,
							})
							.returning();

						timerRecord = newTimer;
						logger.info("Auto-created timer from ploy.yaml", {
							timerId: timerRecord.id,
							name: timerName,
							organizationId: project.organizationId,
						});
					}

					desiredTimerBindings.push({
						bindingName,
						targetId: timerRecord.id,
					});
				}
			}

			await syncBindings(
				deploymentId,
				projectId,
				"timer binding",
				await db.query.projectTimerBinding.findMany({
					where: {
						projectId: { eq: projectId },
					},
				}),
				desiredTimerBindings,
				(binding) =>
					(binding as typeof tables.projectTimerBinding.$inferSelect).timerId,
				async (bindingName, targetId) => {
					await db.insert(tables.projectTimerBinding).values({
						projectId,
						timerId: targetId,
						bindingName,
					});
				},
				async (bindingId, _bindingName, targetId) => {
					await db
						.update(tables.projectTimerBinding)
						.set({ timerId: targetId })
						.where(eq(tables.projectTimerBinding.id, bindingId));
				},
				async (bindingId) => {
					await db
						.delete(tables.projectTimerBinding)
						.where(eq(tables.projectTimerBinding.id, bindingId));
				},
			);

			// Process cron bindings from ploy.yaml.
			// Crons run against the project's production deployment, so only
			// production deploys may mutate `project_cron_binding`. Preview/branch
			// deploys are skipped to avoid changing prod schedules pre-merge.
			if (isProduction) {
				const desiredCronBindings: Array<{
					bindingName: string;
					cronExpression: string;
				}> = [];
				if (ployConfig.cron) {
					addLogEntry(
						deploymentId,
						BuildLogLevel.INFO,
						`Creating cron bindings: ${Object.entries(ployConfig.cron)
							.map(([k, v]) => `${k} -> ${v}`)
							.join(", ")}`,
					);
					logger.info("Processing cron bindings from ploy.yaml", {
						bindings: Object.keys(ployConfig.cron),
					});

					for (const [bindingName, cronExpression] of Object.entries(
						ployConfig.cron,
					)) {
						desiredCronBindings.push({
							bindingName,
							cronExpression,
						});
					}
				}

				const existingCronBindings = await db.query.projectCronBinding.findMany(
					{
						where: {
							projectId: { eq: projectId },
						},
					},
				);

				const desiredCronByName = new Map(
					desiredCronBindings.map((b) => [b.bindingName, b]),
				);

				for (const existing of existingCronBindings) {
					const desired = desiredCronByName.get(existing.bindingName);
					if (!desired) {
						await db
							.delete(tables.projectCronBinding)
							.where(eq(tables.projectCronBinding.id, existing.id));
					} else if (
						existing.cronExpression !== desired.cronExpression ||
						existing.deploymentHost !== project.deploymentUrl
					) {
						await db
							.update(tables.projectCronBinding)
							.set({
								cronExpression: desired.cronExpression,
								deploymentHost: project.deploymentUrl,
							})
							.where(eq(tables.projectCronBinding.id, existing.id));
					}
					desiredCronByName.delete(existing.bindingName);
				}

				for (const [bindingName, desired] of desiredCronByName) {
					await db.insert(tables.projectCronBinding).values({
						projectId,
						bindingName,
						cronExpression: desired.cronExpression,
						deploymentHost: project.deploymentUrl,
					});
				}
			}

			// Process state bindings from ploy.yaml
			const desiredStateBindings: DesiredBinding[] = [];
			if (ployConfig.state) {
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Creating state bindings: ${Object.entries(ployConfig.state)
						.map(([k, v]) => `${k} -> ${v}`)
						.join(", ")}`,
				);
				logger.info("Processing state bindings from ploy.yaml", {
					bindings: Object.keys(ployConfig.state),
				});

				for (const [bindingName, stateName] of Object.entries(
					ployConfig.state,
				)) {
					// Find or create the state in the organization
					let stateRecord = await db.query.state.findFirst({
						where: {
							organizationId: { eq: project.organizationId },
							name: { eq: stateName },
						},
					});

					if (!stateRecord) {
						// Auto-create the state
						const [newState] = await db
							.insert(tables.state)
							.values({
								name: stateName,
								organizationId: project.organizationId,
							})
							.returning();

						stateRecord = newState;
						logger.info("Auto-created state from ploy.yaml", {
							stateId: stateRecord.id,
							name: stateName,
							organizationId: project.organizationId,
						});
					}

					// Ensure a backing database record exists for usage log FK integrity
					await db
						.insert(tables.database)
						.values({
							id: stateRecord.id,
							name: stateName,
							organizationId: project.organizationId,
						})
						.onConflictDoNothing();

					await ensureDatabasePlacement({
						databaseId: stateRecord.id,
					});

					desiredStateBindings.push({
						bindingName,
						targetId: stateRecord.id,
					});
				}
			}

			await syncBindings(
				deploymentId,
				projectId,
				"state binding",
				await db.query.projectStateBinding.findMany({
					where: {
						projectId: { eq: projectId },
					},
				}),
				desiredStateBindings,
				(binding) =>
					(binding as typeof tables.projectStateBinding.$inferSelect).stateId,
				async (bindingName, targetId) => {
					await db.insert(tables.projectStateBinding).values({
						projectId,
						stateId: targetId,
						bindingName,
					});
				},
				async (bindingId, _bindingName, targetId) => {
					await db
						.update(tables.projectStateBinding)
						.set({ stateId: targetId })
						.where(eq(tables.projectStateBinding.id, bindingId));
				},
				async (bindingId) => {
					await db
						.delete(tables.projectStateBinding)
						.where(eq(tables.projectStateBinding.id, bindingId));
				},
			);

			// Process sandbox namespace bindings from ploy.yaml. Unlike other
			// resources there is no org-scoped record to create — the binding is just
			// a namespace name, so we use the binding name as its own stable target.
			const desiredSandboxBindings: DesiredBinding[] = [];
			if (ployConfig.sandbox) {
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Creating sandbox bindings: ${Object.keys(ployConfig.sandbox).join(", ")}`,
				);
				for (const bindingName of Object.keys(ployConfig.sandbox)) {
					desiredSandboxBindings.push({
						bindingName,
						targetId: bindingName,
					});
				}
			}

			// Process cache bindings from ploy.yaml
			const desiredCacheBindings: DesiredBinding[] = [];
			if (ployConfig.cache) {
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Creating cache bindings: ${Object.entries(ployConfig.cache)
						.map(([k, v]) => `${k} -> ${v}`)
						.join(", ")}`,
				);
				logger.info("Processing cache bindings from ploy.yaml", {
					bindings: Object.keys(ployConfig.cache),
				});

				for (const [bindingName, cacheName] of Object.entries(
					ployConfig.cache,
				)) {
					// Find or create the cache resource in the organization
					let cacheRecord = await db.query.cache.findFirst({
						where: {
							organizationId: { eq: project.organizationId },
							name: { eq: cacheName },
						},
					});

					if (!cacheRecord) {
						const [newCache] = await db
							.insert(tables.cache)
							.values({
								name: cacheName,
								organizationId: project.organizationId,
							})
							.returning();

						cacheRecord = newCache;
						logger.info("Auto-created cache from ploy.yaml", {
							cacheId: cacheRecord.id,
							name: cacheName,
							organizationId: project.organizationId,
						});
					}

					desiredCacheBindings.push({
						bindingName,
						targetId: cacheRecord.id,
					});
				}
			}

			await syncBindings(
				deploymentId,
				projectId,
				"sandbox binding",
				await db.query.projectSandboxBinding.findMany({
					where: {
						projectId: { eq: projectId },
					},
				}),
				desiredSandboxBindings,
				(binding) =>
					(binding as typeof tables.projectSandboxBinding.$inferSelect)
						.bindingName,
				async (bindingName) => {
					await db.insert(tables.projectSandboxBinding).values({
						projectId,
						bindingName,
					});
				},
				async () => {
					// Nothing mutable beyond the binding name; no-op.
				},
				async (bindingId) => {
					await db
						.delete(tables.projectSandboxBinding)
						.where(eq(tables.projectSandboxBinding.id, bindingId));
				},
			);

			await syncBindings(
				deploymentId,
				projectId,
				"cache binding",
				await db.query.projectCacheBinding.findMany({
					where: {
						projectId: { eq: projectId },
					},
				}),
				desiredCacheBindings,
				(binding) =>
					(binding as typeof tables.projectCacheBinding.$inferSelect).cacheId,
				async (bindingName, targetId) => {
					await db.insert(tables.projectCacheBinding).values({
						projectId,
						cacheId: targetId,
						bindingName,
					});
				},
				async (bindingId, _bindingName, targetId) => {
					await db
						.update(tables.projectCacheBinding)
						.set({ cacheId: targetId })
						.where(eq(tables.projectCacheBinding.id, bindingId));
				},
				async (bindingId) => {
					await db
						.delete(tables.projectCacheBinding)
						.where(eq(tables.projectCacheBinding.id, bindingId));
				},
			);

			// Process file storage bindings from ploy.yaml
			const desiredFileStorageBindings: DesiredBinding[] = [];
			if (ployConfig.fs) {
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Creating file storage bindings: ${Object.entries(ployConfig.fs)
						.map(([k, v]) => `${k} -> ${v}`)
						.join(", ")}`,
				);
				logger.info("Processing file storage bindings from ploy.yaml", {
					bindings: Object.keys(ployConfig.fs),
				});

				for (const [bindingName, fsName] of Object.entries(ployConfig.fs)) {
					// Find or create the file storage in the organization
					let fsRecord = await db.query.fileStorage.findFirst({
						where: {
							organizationId: { eq: project.organizationId },
							name: { eq: fsName },
						},
					});

					if (!fsRecord) {
						// Auto-create the file storage
						const [newFs] = await db
							.insert(tables.fileStorage)
							.values({
								name: fsName,
								organizationId: project.organizationId,
							})
							.returning();

						fsRecord = newFs;
						logger.info("Auto-created file storage from ploy.yaml", {
							fsId: fsRecord.id,
							name: fsName,
							organizationId: project.organizationId,
						});
					}

					desiredFileStorageBindings.push({
						bindingName,
						targetId: fsRecord.id,
					});
				}
			}

			await syncBindings(
				deploymentId,
				projectId,
				"file storage binding",
				await db.query.projectFileStorageBinding.findMany({
					where: {
						projectId: { eq: projectId },
					},
				}),
				desiredFileStorageBindings,
				(binding) =>
					(binding as typeof tables.projectFileStorageBinding.$inferSelect)
						.fileStorageId,
				async (bindingName, targetId) => {
					await db.insert(tables.projectFileStorageBinding).values({
						projectId,
						fileStorageId: targetId,
						bindingName,
					});
				},
				async (bindingId, _bindingName, targetId) => {
					await db
						.update(tables.projectFileStorageBinding)
						.set({ fileStorageId: targetId })
						.where(eq(tables.projectFileStorageBinding.id, bindingId));
				},
				async (bindingId) => {
					await db
						.delete(tables.projectFileStorageBinding)
						.where(eq(tables.projectFileStorageBinding.id, bindingId));
				},
			);

			// Process auth configuration from ploy.yaml
			const desiredAuthBindings: DesiredBinding[] = [];
			if (ployConfig.auth) {
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					`Creating auth binding: ${ployConfig.auth.binding}`,
				);
				const authBindingName = ployConfig.auth.binding;
				// Derive database name from binding name (e.g., AUTH_DB -> auth_db)
				const authDbName = authBindingName.toLowerCase();

				logger.info("Processing auth configuration from ploy.yaml", {
					bindingName: authBindingName,
					dbName: authDbName,
				});

				// Find or create the database for auth
				let database = await db.query.database.findFirst({
					where: {
						organizationId: { eq: project.organizationId },
						name: { eq: authDbName },
					},
				});

				if (!database) {
					// Auto-create the database
					const [newDatabase] = await db
						.insert(tables.database)
						.values({
							name: authDbName,
							organizationId: project.organizationId,
							region: "us-central1",
						})
						.returning();

					database = newDatabase;
					logger.info("Auto-created database for auth from ploy.yaml", {
						databaseId: database.id,
						name: authDbName,
						organizationId: project.organizationId,
					});
				}

				await ensureDatabasePlacement({
					databaseId: database.id,
				});

				desiredDatabaseBindings.push({
					bindingName: authBindingName,
					targetId: database.id,
				});
				desiredAuthBindings.push({
					bindingName: authBindingName,
					targetId: database.id,
				});
			}

			await syncBindings(
				deploymentId,
				projectId,
				"database binding",
				await db.query.projectDatabaseBinding.findMany({
					where: {
						projectId: { eq: projectId },
					},
				}),
				desiredDatabaseBindings,
				(binding) =>
					(binding as typeof tables.projectDatabaseBinding.$inferSelect)
						.databaseId,
				async (bindingName, targetId) => {
					await db.insert(tables.projectDatabaseBinding).values({
						projectId,
						databaseId: targetId,
						bindingName,
					});
				},
				async (bindingId, _bindingName, targetId) => {
					await db
						.update(tables.projectDatabaseBinding)
						.set({ databaseId: targetId })
						.where(eq(tables.projectDatabaseBinding.id, bindingId));
				},
				async (bindingId) => {
					await db
						.delete(tables.projectDatabaseBinding)
						.where(eq(tables.projectDatabaseBinding.id, bindingId));
				},
			);

			await syncBindings(
				deploymentId,
				projectId,
				"auth binding",
				await db.query.projectAuthBinding.findMany({
					where: {
						projectId: { eq: projectId },
					},
				}),
				desiredAuthBindings,
				(binding) =>
					(binding as typeof tables.projectAuthBinding.$inferSelect).databaseId,
				async (bindingName, targetId) => {
					const jwtSecret = crypto.randomBytes(32).toString("hex");

					await db.insert(tables.projectAuthBinding).values({
						projectId,
						databaseId: targetId,
						bindingName,
						jwtSecret,
					});

					// With the isolated migrator, it initializes auth schemas for
					// every deployment of the project instead.
					const dbServiceUrl = process.env.DB_URL;
					if (migrationExecutor() === "migrator") {
						logger.info("Auth schema initialization deferred to migrator", {
							deploymentId,
							targetId,
						});
					} else if (dbServiceUrl) {
						try {
							await initializeAuthSchema(targetId, dbServiceUrl);
						} catch (error) {
							logger.error(
								"Failed to initialize auth schema, continuing deployment",
								error instanceof Error ? error : new Error(String(error)),
							);
						}
					} else {
						logger.warn(
							"DB_URL not configured, skipping auth schema initialization",
						);
					}
				},
				async (bindingId, bindingName, targetId) => {
					await db
						.update(tables.projectAuthBinding)
						.set({
							databaseId: targetId,
							bindingName,
						})
						.where(eq(tables.projectAuthBinding.id, bindingId));
				},
				async (bindingId) => {
					await db
						.delete(tables.projectAuthBinding)
						.where(eq(tables.projectAuthBinding.id, bindingId));
				},
			);
		} else {
			logger.warn(
				"No ploy.yaml config found in build result, skipping binding processing",
				{
					projectId,
					deploymentId,
				},
			);

			addLogEntry(
				deploymentId,
				BuildLogLevel.WARNING,
				"No ploy.yaml found - skipping binding processing (state, fs, workflow, timer, etc.)",
			);
		}

		const [databaseBindings, authBindings] = await Promise.all([
			db.query.projectDatabaseBinding.findMany({
				where: {
					projectId: { eq: projectId },
				},
			}),
			db.query.projectAuthBinding.findMany({
				where: {
					projectId: { eq: projectId },
				},
			}),
		]);
		const authBindingNames = new Set(
			authBindings.map((binding) => binding.bindingName),
		);
		const hasMigrationTargets = databaseBindings.some(
			(binding) => !authBindingNames.has(binding.bindingName),
		);

		if (migrationExecutor() === "migrator") {
			// The isolated migrator applies database changes from the repository
			// at this commit; the build output only feeds a mismatch warning.
			const applyMigrations = isProduction && hasMigrationTargets;
			if (applyMigrations || authBindings.length > 0) {
				await requestDeploymentMigration({
					deploymentId,
					applyMigrations,
					artifactChecksums:
						applyMigrations && buildResult.migrationsDir
							? await collectMigrationChecksums(buildResult.migrationsDir)
							: null,
				});
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					applyMigrations
						? "Applying DB migrations from the repository in the isolated migrator..."
						: "Preparing Ploy Auth database in the isolated migrator...",
				);
				await waitForDeploymentMigration(deploymentId, {
					checkpoint: () => throwIfCancelled(deploymentId),
				});
			}
		} else if (isProduction && buildResult.migrationsDir) {
			await runProjectDbMigrations({
				deploymentId,
				migrationsDir: buildResult.migrationsDir,
				organizationId: project.organizationId,
				databaseBindings: databaseBindings.map((binding) => ({
					bindingName: binding.bindingName,
					databaseId: binding.databaseId,
				})),
				authBindingNames: [...authBindingNames],
				dbServiceUrl: process.env.DB_URL,
				onApplied: async (migration) => {
					await db.insert(tables.databaseMigrationAudit).values({
						projectId,
						deploymentId,
						databaseId: migration.databaseId,
						bindingName: migration.bindingName,
						commitSha,
						filename: migration.filename,
						checksum: migration.checksum,
						source: "build",
					});
				},
			});
		}

		logger.info("Build successful, starting upload", {
			repositoryId,
			outputDir: buildResult.outputDir,
		});

		// Abort before uploading if the deployment was canceled during the build.
		await throwIfCancelled(deploymentId);

		await db
			.update(tables.deployment)
			.set({
				status: DeploymentStatus.UPLOADING,
			})
			.where(
				and(
					eq(tables.deployment.id, deploymentId),
					inArray(tables.deployment.status, IN_PROGRESS_STATUSES),
				),
			);

		const uploadResult = await uploadToS3(
			buildResult.outputDir,
			projectId,
			deploymentId,
			effectiveProjectKind,
			{
				assetsDir: buildResult.assetsDir,
			},
		);

		if (!usesSandbox(project.organizationId)) {
			await cleanupDynamicBuildDirectory(buildResult.outputDir);
		}

		if (!uploadResult.success) {
			await db
				.update(tables.deployment)
				.set({
					status: DeploymentStatus.FAILURE,
					errorMessage: uploadResult.error,
					completedAt: new Date(),
				})
				.where(
					and(
						eq(tables.deployment.id, deploymentId),
						inArray(tables.deployment.status, [
							DeploymentStatus.PENDING,
							DeploymentStatus.SYNCING,
							DeploymentStatus.BUILDING,
							DeploymentStatus.UPLOADING,
						]),
					),
				);

			throw new Error(`Upload failed: ${String(uploadResult.error)}`);
		}

		logger.info("Deployment completed", {
			repositoryId,
			uploadedFiles: uploadResult.uploadedFiles,
			uploadDirSize: uploadResult.uploadDirSize,
			baseUrl: uploadResult.baseUrl,
		});

		await throwIfCancelled(deploymentId);
		const completed = await db
			.update(tables.deployment)
			.set({
				status: DeploymentStatus.SUCCESS,
				uploadedFiles: uploadResult.uploadedFiles,
				uploadDirSize: uploadResult.uploadDirSize,
				baseUrl: uploadResult.baseUrl,
				// Skew protection is on by default; opt out via `skew_protection: false`.
				// Persisted per-build so the edge can honor deployment pins for this
				// deployment without re-reading config.
				skewProtection: ployConfig?.skew_protection !== false,
				completedAt: new Date(),
			})
			.where(
				and(
					eq(tables.deployment.id, deploymentId),
					inArray(tables.deployment.status, [
						DeploymentStatus.PENDING,
						DeploymentStatus.SYNCING,
						DeploymentStatus.BUILDING,
						DeploymentStatus.UPLOADING,
					]),
				),
			)
			.returning({ id: tables.deployment.id });
		if (!completed.length) {
			throw new Error("Deployment is no longer active");
		}

		// Only update latestDeploymentId for production deployments (default branch)
		if (isProduction) {
			await db
				.update(tables.project)
				.set({
					latestDeploymentId: deploymentId,
				})
				.where(eq(tables.project.id, projectId));
		}

		return {
			uploadedFiles: uploadResult.uploadedFiles,
			baseUrl: uploadResult.baseUrl,
		};
	} finally {
		if (finalizationOwner) {
			await releaseLock(finalizationKey, finalizationOwner);
		}
		if (owner) {
			owner.finalizationLockOwner = undefined;
			owner.finalizationLockKey = undefined;
		}
	}
}

async function countRepositoryFiles(
	repositoryId: string,
	deploymentId: string,
	commitSha: string,
): Promise<number> {
	try {
		logger.info("Counting repository files", { repositoryId, commitSha });

		// Get repository info
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.id, repositoryId))
			.limit(1);

		if (!repository) {
			logger.error("Repository not found", { repositoryId });
			addLogEntry(
				deploymentId,
				BuildLogLevel.ERROR,
				`Repository not found: ${repositoryId}`,
			);
			return 0;
		}

		// Get GitHub token for the user
		const token = await getGitHubToken(repository.userId);
		if (!token) {
			logger.error("No GitHub token found for user", {
				userId: repository.userId,
				repositoryId,
			});
			addLogEntry(
				deploymentId,
				BuildLogLevel.ERROR,
				"No GitHub token found. Please reconnect your GitHub account.",
			);
			return 0;
		}

		const octokit = createOctokit(token);

		// Parse owner and repo name from full name (e.g., "owner/repo")
		const [owner, repo] = repository.fullName.split("/");

		// Get all .mdx files from the repository at the specific commit
		const { data: tree } = await octokit.rest.git.getTree({
			owner,
			repo,
			tree_sha: commitSha,
			recursive: "true",
		});

		// Filter for .mdx and .md files only, excluding README.md
		const mdxFiles = tree.tree.filter(
			(file) =>
				file.type === "blob" &&
				file.path &&
				(file.path.endsWith(".mdx") || file.path.endsWith(".md")) &&
				!file.path.toLowerCase().endsWith("readme.md"),
		);

		logger.info("Found files", {
			repositoryId,
			fileCount: mdxFiles.length,
		});

		// Update repository lastSyncAt timestamp
		await db
			.update(tables.repository)
			.set({ lastSyncAt: new Date() })
			.where(eq(tables.repository.id, repositoryId));

		// Update deployment record
		await db
			.update(tables.deployment)
			.set({
				filesProcessed: mdxFiles.length,
				status: DeploymentStatus.BUILDING,
			})
			.where(
				and(
					eq(tables.deployment.id, deploymentId),
					inArray(tables.deployment.status, IN_PROGRESS_STATUSES),
				),
			);

		return mdxFiles.length;
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		const errorStack = error instanceof Error ? error.stack : undefined;

		logger.error(
			`Failed to count files for repository ${repositoryId}`,
			error instanceof Error ? error : new Error(String(error)),
		);

		// Add build log entry with full error details
		addLogEntry(
			deploymentId,
			BuildLogLevel.ERROR,
			`Failed to sync repository: ${errorMessage}${errorStack ? `\n\nStack trace:\n${errorStack}` : ""}`,
		);

		// Update deployment with error
		await db
			.update(tables.deployment)
			.set({
				status: DeploymentStatus.FAILURE,
				errorMessage: toDeploymentErrorMessage(errorMessage),
				completedAt: new Date(),
			})
			.where(
				and(
					eq(tables.deployment.id, deploymentId),
					inArray(tables.deployment.status, [
						DeploymentStatus.PENDING,
						DeploymentStatus.SYNCING,
						DeploymentStatus.BUILDING,
						DeploymentStatus.UPLOADING,
					]),
				),
			);

		throw error;
	}
}

export async function processDeploymentJob(job: DeploymentJob): Promise<void> {
	const { repositoryId, commitSha, deploymentId } = job;

	logger.info("Processing deployment job", {
		repositoryId,
		commitSha,
		deploymentId,
	});

	const lockKey = `deployment:${deploymentId}`;
	let lockOwner: string | null = null;
	let buildLockKey: string | null = null;
	let buildLockOwner: string | null = null;
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let renewing = false;

	try {
		// Try to acquire lock for this deployment
		lockOwner = await acquireLock(lockKey);
		if (!lockOwner) {
			logger.info("Deployment is already being processed by another worker", {
				deploymentId,
			});
			return;
		}

		logger.info("Lock acquired for deployment", { deploymentId });

		runningDeployments.set(deploymentId, {
			deploymentId,
			lockKey,
			lockOwner,
			buildLockKey: null,
			buildLockOwner: null,
		});
		// Picked up while the builder began shutting down: leave it pending for
		// the next builder instead of starting work that will be interrupted.
		if (isShutdownRequested()) {
			return;
		}

		heartbeat = setInterval(() => {
			const owner = runningDeployments.get(deploymentId);
			if (!owner || renewing) {
				return;
			}
			renewing = true;
			void (async () => {
				for (const [key, token] of [
					[owner.lockKey, owner.lockOwner],
					[owner.buildLockKey, owner.buildLockOwner],
					[owner.finalizationLockKey, owner.finalizationLockOwner],
				]) {
					if (key && token && !(await renewLock(key, token))) {
						throw new Error("Deployment ownership lost");
					}
				}
			})()
				.catch(async () => {
					owner.leaseLost = true;
					await cancelBuild(deploymentId);
				})
				.catch((error) =>
					logger.warn("Failed to stop build after losing ownership", {
						deploymentId,
						error: String(error),
					}),
				)
				.finally(() => {
					renewing = false;
				});
		}, 15_000);
		heartbeat.unref();

		// Get deployment and project info
		const [deployment] = await db.query.deployment.findMany({
			where: { id: { eq: deploymentId } },
			with: {
				project: {
					with: {
						repository: true,
					},
				},
			},
			limit: 1,
		});

		if (!deployment || !deployment.project) {
			logger.error("Deployment or project not found", { deploymentId });
			addLogEntry(
				deploymentId,
				BuildLogLevel.ERROR,
				"Deployment or project not found. The deployment record may have been deleted.",
			);
			return;
		}

		// Skip if deployment is not in a processable state
		if (
			deployment.status !== DeploymentStatus.PENDING &&
			deployment.status !== DeploymentStatus.SYNCING &&
			deployment.status !== DeploymentStatus.BUILDING &&
			deployment.status !== DeploymentStatus.UPLOADING
		) {
			logger.info("Deployment is not in a processable state, skipping", {
				deploymentId,
				status: deployment.status,
			});
			return;
		}

		const repository = deployment.project.repository;

		if (!repository) {
			logger.error("Repository not found for deployment", { deploymentId });
			addLogEntry(
				deploymentId,
				BuildLogLevel.ERROR,
				"Repository not found. The repository may have been disconnected from the project.",
			);
			return;
		}

		// Serialise builds per project: all branches share one build directory.
		buildLockKey = usesSandbox(deployment.project.organizationId)
			? branchBuildLockKey(deployment.project.id, deployment.branch)
			: getProjectBuildLockKey(deployment.project.id);
		logger.info("Attempting to acquire build lock", {
			buildLockKey,
			branch: deployment.branch,
			projectId: deployment.project.id,
			clearCache: deployment.clearCache,
		});

		buildLockOwner = await acquireLock(buildLockKey);
		if (!buildLockOwner) {
			return;
		}

		const runningDeployment = runningDeployments.get(deploymentId);
		if (runningDeployment) {
			runningDeployment.buildLockKey = buildLockKey;
			runningDeployment.buildLockOwner = buildLockOwner;
		}

		// Poll results can be stale or come from another builder. Check queue
		// order while holding the project lock, before touching shared files.
		if (!(await isNextDeployment(deploymentId))) {
			return;
		}
		await throwIfCancelled(deploymentId);

		// Clear the shared project build directory now that the lock is held.
		// Doing this here (rather than inside buildProject) ensures no other
		// branch build can be using the directory at the same time.
		if (
			deployment.clearCache &&
			!usesSandbox(deployment.project.organizationId)
		) {
			const buildDir = process.env.BUILD_DIR ?? "/tmp/build";
			const isDynamic =
				deployment.project.kind === ProjectKind.DYNAMIC ||
				(deployment.project.kind as string) === "dynamic";
			const dirName = `ploy-${isDynamic ? "dynamic" : "static"}-${deployment.project.id}`;
			const tempDir = join(buildDir, dirName);
			try {
				await rm(tempDir, { recursive: true, force: true });
				logger.info("Cleared build cache directory", { tempDir });
				addLogEntry(
					deploymentId,
					BuildLogLevel.INFO,
					"Build cache cleared. Starting fresh build...",
				);
			} catch (clearError) {
				logger.warn(
					"Failed to clear build cache directory",
					clearError instanceof Error
						? clearError
						: new Error(String(clearError)),
				);
			}
		}

		// Get GitHub token for the user
		const token = await getGitHubToken(repository.userId);
		if (!token) {
			logger.error("No GitHub token found for deployment", {
				userId: repository.userId,
				repositoryId,
			});

			addLogEntry(
				deploymentId,
				BuildLogLevel.ERROR,
				"No GitHub token found. Please reconnect your GitHub account to continue deployments.",
			);

			// Mark deployment as failed
			await db
				.update(tables.deployment)
				.set({
					status: DeploymentStatus.FAILURE,
					errorMessage: GITHUB_AUTH_ERROR_MESSAGE,
					completedAt: new Date(),
				})
				.where(
					and(
						eq(tables.deployment.id, deploymentId),
						inArray(tables.deployment.status, [
							DeploymentStatus.PENDING,
							DeploymentStatus.SYNCING,
							DeploymentStatus.BUILDING,
							DeploymentStatus.UPLOADING,
						]),
					),
				);

			return;
		}

		const octokit = createOctokit(token);
		const [owner, repo] = repository.fullName.split("/");

		const appToken = await getGitHubAppInstallationToken(repositoryId);
		const appOctokit = appToken ? createOctokit(appToken) : octokit;

		// Determine if this is a production deployment
		const isProduction = deployment.branch === repository.defaultBranch;

		// Create GitHub deployment
		const githubDeploymentId = await createGitHubDeployment(
			octokit,
			owner,
			repo,
			commitSha,
			deployment.branch,
			isProduction,
			deployment.project.deploymentUrl,
		);

		// Update deployment status to syncing and save GitHub deployment ID
		await db
			.update(tables.deployment)
			.set({
				status: DeploymentStatus.SYNCING,
				...(githubDeploymentId && { githubDeploymentId }),
			})
			.where(
				and(
					eq(tables.deployment.id, deploymentId),
					inArray(tables.deployment.status, IN_PROGRESS_STATUSES),
				),
			);

		// Get the deployment environment URL (custom domain or preview URL)
		const environmentUrl = await getDeploymentEnvironmentUrl(
			deployment.project.id,
			commitSha,
			deployment.branch,
			repository.defaultBranch,
			deployment.project.deploymentUrl,
		);

		// Update aggregated commit status (considers all projects for this commit)
		await updateAggregatedCommitStatus(
			octokit,
			owner,
			repo,
			repositoryId,
			commitSha,
			deployment.branch,
		);

		// Update GitHub deployment status to pending with environment URL
		if (githubDeploymentId) {
			await updateGitHubDeploymentStatus(
				octokit,
				owner,
				repo,
				githubDeploymentId,
				"pending",
				environmentUrl,
				"Building...",
			);
		}

		// Log deployment start
		addLogEntry(
			deploymentId,
			BuildLogLevel.INFO,
			`Starting deployment for ${repository.fullName}@${commitSha.substring(0, 7)} on branch ${deployment.branch}`,
		);

		// Abort if the deployment was canceled before the build started.
		await throwIfCancelled(deploymentId);

		// Count files
		await countRepositoryFiles(repositoryId, deploymentId, commitSha);

		// Abort if the deployment was canceled during file counting.
		await throwIfCancelled(deploymentId);

		// Perform deployment
		await performDeployment(
			repositoryId,
			deploymentId,
			deployment.project.id,
			deployment.project.kind,
			isProduction,
			commitSha,
		);

		// Remove from running deployments immediately after success
		// This prevents the shutdown handler from overwriting the SUCCESS status
		runningDeployments.delete(deploymentId);

		// Release locks immediately after successful deployment
		// This ensures locks are released as soon as possible and not held during GitHub API calls
		if (buildLockOwner && buildLockKey) {
			try {
				await releaseLock(buildLockKey, buildLockOwner);
				logger.info("Build lock released after successful deployment", {
					buildLockKey,
				});
				buildLockOwner = null;
			} catch (lockError) {
				logger.error(
					"Failed to release build lock after successful deployment",
					lockError instanceof Error ? lockError : new Error(String(lockError)),
				);
			}
		}

		// Update aggregated commit status (considers all projects for this commit)
		await updateAggregatedCommitStatus(
			octokit,
			owner,
			repo,
			repositoryId,
			commitSha,
			deployment.branch,
		);

		// Update GitHub deployment status to success
		if (githubDeploymentId) {
			await updateGitHubDeploymentStatus(
				octokit,
				owner,
				repo,
				githubDeploymentId,
				"success",
				environmentUrl,
				"Project deployed successfully",
			);
		}

		// Update consolidated PR comment with all deployments for this commit
		await updateConsolidatedPrCommentForCommit(
			appOctokit,
			repositoryId,
			commitSha,
			deployment.branch,
		);

		logger.info("Deployment job completed successfully", {
			repositoryId,
			commitSha,
			deploymentId,
			environmentUrl,
		});
	} catch (error) {
		const attempt = runningDeployments.get(deploymentId);
		if (
			attempt?.leaseLost ||
			(lockOwner && !(await renewLock(lockKey, lockOwner)))
		) {
			return;
		}
		// If the deployment was canceled, don't mark it as failed. The status is
		// already CANCELED in the DB (set by the API), and the guarded status
		// writes above are no-ops for a canceled deployment. The finally block
		// still releases the locks.
		if (
			error instanceof DeploymentCancelledError ||
			(await isDeploymentCancelled(deploymentId))
		) {
			logger.info("Deployment was canceled, stopping build", { deploymentId });
			addLogEntry(
				deploymentId,
				BuildLogLevel.INFO,
				"Deployment canceled by user. Build stopped.",
			);
			return;
		}

		// A builder shutdown aborted the job: report why instead of the abort
		// error. Jobs that don't unwind in time are failed by the worker.
		const interrupted = attempt?.shutdownRequested === true;
		// Builder restarts and lost build sandboxes are platform faults, not the
		// project's: queue a fresh attempt of the same commit automatically.
		const redeployed =
			(interrupted || isPlatformInterruption(error)) &&
			(await tryRedeployInterrupted(deploymentId));
		const reason = error instanceof Error ? error.message : String(error);
		const errorMessage = redeployed
			? redeployedMessage(
					interrupted
						? BUILDER_RESTART_REASON
						: `The build environment was interrupted (${reason}).`,
				)
			: interrupted
				? BUILDER_SHUTDOWN_MESSAGE
				: reason;
		const errorStack =
			!interrupted && !redeployed && error instanceof Error
				? error.stack
				: undefined;

		logger.error(
			"Deployment job processing failed",
			error instanceof Error ? error : new Error(String(error)),
		);

		// Add build log entry with full error details
		addLogEntry(
			deploymentId,
			BuildLogLevel.ERROR,
			`Deployment failed: ${errorMessage}${errorStack ? `\n\nStack trace:\n${errorStack}` : ""}`,
		);

		// Always mark the deployment as failed first, so it never gets stuck
		// in a non-terminal status (pending/syncing/building/uploading) even if
		// the GitHub status update below fails or is skipped.
		try {
			await db
				.update(tables.deployment)
				.set({
					status: DeploymentStatus.FAILURE,
					errorMessage: toDeploymentErrorMessage(errorMessage),
					completedAt: new Date(),
				})
				.where(
					and(
						eq(tables.deployment.id, deploymentId),
						inArray(tables.deployment.status, [
							DeploymentStatus.PENDING,
							DeploymentStatus.SYNCING,
							DeploymentStatus.BUILDING,
							DeploymentStatus.UPLOADING,
						]),
					),
				);
		} catch (dbError) {
			logger.error(
				"Failed to mark deployment as failure",
				dbError instanceof Error ? dbError : new Error(String(dbError)),
			);
		}

		// Try to mark status check as failed
		try {
			const [repository] = await db
				.select()
				.from(tables.repository)
				.where(eq(tables.repository.id, repositoryId))
				.limit(1);

			if (repository) {
				const token = await getGitHubToken(repository.userId);
				if (token) {
					const octokit = createOctokit(token);
					const [owner, repo] = repository.fullName.split("/");

					const appToken = await getGitHubAppInstallationToken(repositoryId);
					const appOctokit = appToken ? createOctokit(appToken) : octokit;

					// Truncate error message for GitHub (limit is 140 chars)
					const truncatedError =
						errorMessage.length > 100
							? `${errorMessage.substring(0, 97)}...`
							: errorMessage;

					// Get deployment details to construct environment URL
					const [failedDeployment] = await db
						.select()
						.from(tables.deployment)
						.where(eq(tables.deployment.id, deploymentId))
						.limit(1);

					let environmentUrl: string | undefined;
					if (failedDeployment) {
						const [project] = await db
							.select()
							.from(tables.project)
							.where(eq(tables.project.id, failedDeployment.projectId))
							.limit(1);

						if (project) {
							environmentUrl = await getDeploymentEnvironmentUrl(
								project.id,
								commitSha,
								failedDeployment.branch,
								repository.defaultBranch,
								project.deploymentUrl,
							);
						}
					}

					// Update aggregated commit status (considers all projects for this commit)
					if (failedDeployment) {
						await updateAggregatedCommitStatus(
							octokit,
							owner,
							repo,
							repositoryId,
							commitSha,
							failedDeployment.branch,
						);
					}

					// Update GitHub deployment status to failure
					if (failedDeployment?.githubDeploymentId) {
						await updateGitHubDeploymentStatus(
							octokit,
							owner,
							repo,
							failedDeployment.githubDeploymentId,
							"failure",
							environmentUrl,
							`Deployment failed: ${truncatedError}`,
						);
					}

					// Update consolidated PR comment with all deployments for this commit
					if (failedDeployment) {
						await updateConsolidatedPrCommentForCommit(
							appOctokit,
							repositoryId,
							commitSha,
							failedDeployment.branch,
						);
					}
				}
			}
		} catch (statusError) {
			logger.error(
				"Failed to update commit status to failure",
				statusError instanceof Error
					? statusError
					: new Error(String(statusError)),
			);
		}

		throw error;
	} finally {
		if (heartbeat) {
			clearInterval(heartbeat);
		}
		await disposeBuildArtifacts(deploymentId).catch((error) =>
			logger.warn("Could not dispose build artifacts", {
				deploymentId,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		if (
			lockOwner &&
			runningDeployments.get(deploymentId)?.lockOwner === lockOwner
		) {
			runningDeployments.delete(deploymentId);
		}

		// Always release the build lock first if it was acquired
		if (buildLockOwner && buildLockKey) {
			try {
				await releaseLock(buildLockKey, buildLockOwner);
				logger.info("Build lock released", { buildLockKey });
			} catch (lockError) {
				logger.error(
					"Failed to release build lock",
					lockError instanceof Error ? lockError : new Error(String(lockError)),
				);
			}
		}

		// Always release the deployment lock if it was acquired
		if (lockOwner) {
			try {
				await releaseLock(lockKey, lockOwner);
				logger.info("Lock released for deployment", { deploymentId });
			} catch (lockError) {
				logger.error(
					"Failed to release lock for deployment",
					lockError instanceof Error ? lockError : new Error(String(lockError)),
				);
			}
		}
	}
}

export async function processPendingDeployments(
	deploymentSemaphore: Semaphore | null,
): Promise<void> {
	try {
		if (!deploymentSemaphore) {
			logger.warn(
				"Deployment semaphore not initialized, skipping pending deployments",
			);
			return;
		}

		// Check if we have available slots
		if (deploymentSemaphore.getAvailablePermits() === 0) {
			return;
		}

		// Fetch pending deployments up to the number of available slots
		const availableSlots = deploymentSemaphore.getAvailablePermits();
		const deployments = await findPendingDeployments(availableSlots);

		if (deployments.length === 0) {
			return;
		}

		logger.info("Found pending deployments to process", {
			count: deployments.length,
			availableSlots,
		});

		// Process each deployment concurrently
		const promises = deployments.map(async (deployment) => {
			// eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
			if (!deploymentSemaphore) {
				return;
			}

			// Validate deployment before acquiring semaphore
			if (
				!deployment.project ||
				!deployment.project.repositoryId ||
				!deployment.project.repository
			) {
				logger.error("Deployment has no project or repository", {
					deploymentId: deployment.id,
					projectId: deployment.projectId,
				});
				return;
			}

			// Acquire semaphore slot
			await deploymentSemaphore.acquire();

			try {
				const job: DeploymentJob = {
					repositoryId: deployment.project.repositoryId,
					commitSha: deployment.commitSha,
					deploymentId: deployment.id,
				};

				await processDeploymentJob(job);
			} catch (error) {
				logger.error(
					`Failed to process deployment: ${deployment.id}`,
					error instanceof Error ? error : new Error(String(error)),
				);
			} finally {
				// Release semaphore slot
				deploymentSemaphore.release();
			}
		});

		// Don't await here - let deployments run in background
		// The semaphore will control concurrency
		void Promise.all(promises);
	} catch (error) {
		logger.error(
			"Error in processPendingDeployments",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}
