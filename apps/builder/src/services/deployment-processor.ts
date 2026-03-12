import crypto from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { addLogEntry } from "@/utils/add-log-entry.js";

import {
	and,
	BuildLogLevel,
	db,
	DeploymentStatus,
	eq,
	getGitHubAppInstallationToken,
	getGitHubToken,
	inArray,
	ProjectKind,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { constructPloyUrls, substituteEnvVars } from "@meetploy/shared";

import { initializeAuthSchema } from "./auth-schema.js";
import { buildProject, cleanupDynamicBuildDirectory } from "./build.js";
import {
	createGitHubDeployment,
	createOctokit,
	getDeploymentEnvironmentUrl,
	updateAggregatedCommitStatus,
	updateConsolidatedPrCommentForCommit,
	updateGitHubDeploymentStatus,
} from "./github-status.js";
import {
	acquireLock,
	releaseLock,
	runningDeployments,
} from "./lock-manager.js";
import {
	getWorkflowName,
	getWorkflowStepTimeout,
	getWorkflowTimeout,
	mapKindToProjectKind,
	normalizePloyConfig,
} from "./ploy-config.js";
import { uploadToS3 } from "./upload.js";

import type { Semaphore } from "./lock-manager.js";

// Branch lock configuration
const BRANCH_LOCK_MAX_WAIT_MS = 60 * 60 * 1000; // 1 hour
const BRANCH_LOCK_INITIAL_RETRY_DELAY_MS = 5000; // 5 seconds
const BRANCH_LOCK_MAX_RETRY_DELAY_MS = 60000; // 60 seconds

export interface DeploymentJob {
	repositoryId: string;
	commitSha: string;
	deploymentId: string;
	commits?: any[];
}

interface BindingRecord {
	id: string;
	bindingName: string;
}

async function deleteRemovedBindings(
	deploymentId: string,
	projectId: string,
	bindingType: string,
	existingBindings: BindingRecord[],
	desiredBindingNames: Set<string>,
	deleteBinding: (bindingId: string) => Promise<void>,
): Promise<void> {
	for (const existingBinding of existingBindings) {
		if (desiredBindingNames.has(existingBinding.bindingName)) {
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
		throw new Error("No GitHub token found for user");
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

	const basePath = project.base ?? undefined;
	const isMonorepo = project.monorepo;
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
		...substitutedEnvVars,
		PLOY_URL: ployUrls.url,
		PLOY_SHA_URL: ployUrls.shaUrl,
		PLOY_BRANCH_URL: ployUrls.branchUrl,
		PLOY_LIVE_URL: ployUrls.liveUrl,
		PLOY_BRANCH: ployUrls.branch,
		PLOY_COMMIT: ployUrls.commit,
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
		isMonorepo,
	});

	const buildResult = await buildProject(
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
		const desiredDatabaseBindingNames = new Set(
			Object.keys(ployConfig.db ?? {}),
		);
		if (ployConfig.auth) {
			desiredDatabaseBindingNames.add(ployConfig.auth.binding);
		}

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
			hasCache: !!ployConfig.cache,
			hasState: !!ployConfig.state,
			hasFs: !!ployConfig.fs,
			hasAuth: !!ployConfig.auth,
			hasEnv: !!ployConfig.env,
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

		// Update base path in database if specified in ploy.yaml
		if (ployConfig.base) {
			await db
				.update(tables.project)
				.set({
					base: ployConfig.base,
					baseDirectory: ployConfig.base,
				})
				.where(eq(tables.project.id, projectId));
		}

		// Update monorepo flag in database if specified in ploy.yaml
		if (ployConfig.monorepo !== undefined) {
			await db
				.update(tables.project)
				.set({
					monorepo: ployConfig.monorepo,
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

		// Persist ploy.yaml env declarations (key-value pairs) to the project
		await db
			.update(tables.project)
			.set({
				ployYamlEnv: ployConfig.env ?? null,
			})
			.where(eq(tables.project.id, projectId));

		if (ployConfig.env) {
			logger.info("Updated ploy.yaml env declarations", {
				projectId,
				keys: Object.keys(ployConfig.env),
			});
		}

		// Process database bindings from ploy.yaml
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

				// Find or create the binding
				const existingBinding = await db.query.projectDatabaseBinding.findFirst(
					{
						where: {
							projectId: { eq: projectId },
							bindingName: { eq: bindingName },
						},
					},
				);

				if (!existingBinding) {
					// Create the binding
					await db.insert(tables.projectDatabaseBinding).values({
						projectId,
						databaseId: database.id,
						bindingName,
					});

					logger.info("Created database binding from ploy.yaml", {
						projectId,
						databaseId: database.id,
						bindingName,
					});
				} else if (existingBinding.databaseId !== database.id) {
					// Update the binding to point to the new database
					await db
						.update(tables.projectDatabaseBinding)
						.set({ databaseId: database.id })
						.where(eq(tables.projectDatabaseBinding.id, existingBinding.id));

					logger.info("Updated database binding from ploy.yaml", {
						projectId,
						databaseId: database.id,
						bindingName,
						previousDatabaseId: existingBinding.databaseId,
					});
				}
			}
		}

		await deleteRemovedBindings(
			deploymentId,
			projectId,
			"database binding",
			await db.query.projectDatabaseBinding.findMany({
				where: {
					projectId: { eq: projectId },
				},
			}),
			desiredDatabaseBindingNames,
			async (bindingId) => {
				await db
					.delete(tables.projectDatabaseBinding)
					.where(eq(tables.projectDatabaseBinding.id, bindingId));
			},
		);

		// Process queue bindings from ploy.yaml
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

			for (const [bindingName, queueName] of Object.entries(ployConfig.queue)) {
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

				// Find or create the binding
				const existingBinding = await db.query.projectQueueBinding.findFirst({
					where: {
						projectId: { eq: projectId },
						bindingName: { eq: bindingName },
					},
				});

				if (!existingBinding) {
					// Create the binding
					await db.insert(tables.projectQueueBinding).values({
						projectId,
						queueId: queue.id,
						bindingName,
					});

					logger.info("Created queue binding from ploy.yaml", {
						projectId,
						queueId: queue.id,
						bindingName,
					});
				} else if (existingBinding.queueId !== queue.id) {
					// Update the binding to point to the new queue
					await db
						.update(tables.projectQueueBinding)
						.set({ queueId: queue.id })
						.where(eq(tables.projectQueueBinding.id, existingBinding.id));

					logger.info("Updated queue binding from ploy.yaml", {
						projectId,
						queueId: queue.id,
						bindingName,
						previousQueueId: existingBinding.queueId,
					});
				}
			}
		}

		await deleteRemovedBindings(
			deploymentId,
			projectId,
			"queue binding",
			await db.query.projectQueueBinding.findMany({
				where: {
					projectId: { eq: projectId },
				},
			}),
			new Set(Object.keys(ployConfig.queue ?? {})),
			async (bindingId) => {
				await db
					.delete(tables.projectQueueBinding)
					.where(eq(tables.projectQueueBinding.id, bindingId));
			},
		);

		// Process workflow bindings from ploy.yaml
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

				// Find or create the binding
				const existingBinding = await db.query.projectWorkflowBinding.findFirst(
					{
						where: {
							projectId: { eq: projectId },
							bindingName: { eq: bindingName },
						},
					},
				);

				if (!existingBinding) {
					// Create the binding
					await db.insert(tables.projectWorkflowBinding).values({
						projectId,
						workflowId: workflow.id,
						bindingName,
					});

					logger.info("Created workflow binding from ploy.yaml", {
						projectId,
						workflowId: workflow.id,
						bindingName,
					});
				} else if (existingBinding.workflowId !== workflow.id) {
					// Update the binding to point to the new workflow
					await db
						.update(tables.projectWorkflowBinding)
						.set({ workflowId: workflow.id })
						.where(eq(tables.projectWorkflowBinding.id, existingBinding.id));

					logger.info("Updated workflow binding from ploy.yaml", {
						projectId,
						workflowId: workflow.id,
						bindingName,
						previousWorkflowId: existingBinding.workflowId,
					});
				}
			}
		}

		await deleteRemovedBindings(
			deploymentId,
			projectId,
			"workflow binding",
			await db.query.projectWorkflowBinding.findMany({
				where: {
					projectId: { eq: projectId },
				},
			}),
			new Set(Object.keys(ployConfig.workflow ?? {})),
			async (bindingId) => {
				await db
					.delete(tables.projectWorkflowBinding)
					.where(eq(tables.projectWorkflowBinding.id, bindingId));
			},
		);

		// Process timer bindings from ploy.yaml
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

			for (const [bindingName, timerName] of Object.entries(ployConfig.timer)) {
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

				// Find or create the binding
				const existingBinding = await db.query.projectTimerBinding.findFirst({
					where: {
						projectId: { eq: projectId },
						bindingName: { eq: bindingName },
					},
				});

				if (!existingBinding) {
					// Create the binding
					await db.insert(tables.projectTimerBinding).values({
						projectId,
						timerId: timerRecord.id,
						bindingName,
					});

					logger.info("Created timer binding from ploy.yaml", {
						projectId,
						timerId: timerRecord.id,
						bindingName,
					});
				} else if (existingBinding.timerId !== timerRecord.id) {
					// Update the binding to point to the new timer
					await db
						.update(tables.projectTimerBinding)
						.set({ timerId: timerRecord.id })
						.where(eq(tables.projectTimerBinding.id, existingBinding.id));

					logger.info("Updated timer binding from ploy.yaml", {
						projectId,
						timerId: timerRecord.id,
						bindingName,
						previousTimerId: existingBinding.timerId,
					});
				}
			}
		}

		await deleteRemovedBindings(
			deploymentId,
			projectId,
			"timer binding",
			await db.query.projectTimerBinding.findMany({
				where: {
					projectId: { eq: projectId },
				},
			}),
			new Set(Object.keys(ployConfig.timer ?? {})),
			async (bindingId) => {
				await db
					.delete(tables.projectTimerBinding)
					.where(eq(tables.projectTimerBinding.id, bindingId));
			},
		);

		// Process cache bindings from ploy.yaml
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

			for (const [bindingName, cacheName] of Object.entries(ployConfig.cache)) {
				// Find or create the cache in the organization
				let cacheRecord = await db.query.cache.findFirst({
					where: {
						organizationId: { eq: project.organizationId },
						name: { eq: cacheName },
					},
				});

				if (!cacheRecord) {
					// Auto-create the cache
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

				// Find or create the binding
				const existingBinding = await db.query.projectCacheBinding.findFirst({
					where: {
						projectId: { eq: projectId },
						bindingName: { eq: bindingName },
					},
				});

				if (!existingBinding) {
					// Create the binding
					await db.insert(tables.projectCacheBinding).values({
						projectId,
						cacheId: cacheRecord.id,
						bindingName,
					});

					logger.info("Created cache binding from ploy.yaml", {
						projectId,
						cacheId: cacheRecord.id,
						bindingName,
					});
				} else if (existingBinding.cacheId !== cacheRecord.id) {
					// Update the binding to point to the new cache
					await db
						.update(tables.projectCacheBinding)
						.set({ cacheId: cacheRecord.id })
						.where(eq(tables.projectCacheBinding.id, existingBinding.id));

					logger.info("Updated cache binding from ploy.yaml", {
						projectId,
						cacheId: cacheRecord.id,
						bindingName,
						previousCacheId: existingBinding.cacheId,
					});
				}
			}
		}

		await deleteRemovedBindings(
			deploymentId,
			projectId,
			"cache binding",
			await db.query.projectCacheBinding.findMany({
				where: {
					projectId: { eq: projectId },
				},
			}),
			new Set(Object.keys(ployConfig.cache ?? {})),
			async (bindingId) => {
				await db
					.delete(tables.projectCacheBinding)
					.where(eq(tables.projectCacheBinding.id, bindingId));
			},
		);

		// Process state bindings from ploy.yaml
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

			for (const [bindingName, stateName] of Object.entries(ployConfig.state)) {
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

				// Find or create the binding
				const existingBinding = await db.query.projectStateBinding.findFirst({
					where: {
						projectId: { eq: projectId },
						bindingName: { eq: bindingName },
					},
				});

				if (!existingBinding) {
					// Create the binding
					await db.insert(tables.projectStateBinding).values({
						projectId,
						stateId: stateRecord.id,
						bindingName,
					});

					logger.info("Created state binding from ploy.yaml", {
						projectId,
						stateId: stateRecord.id,
						bindingName,
					});
				} else if (existingBinding.stateId !== stateRecord.id) {
					// Update the binding to point to the new state
					await db
						.update(tables.projectStateBinding)
						.set({ stateId: stateRecord.id })
						.where(eq(tables.projectStateBinding.id, existingBinding.id));

					logger.info("Updated state binding from ploy.yaml", {
						projectId,
						stateId: stateRecord.id,
						bindingName,
						previousStateId: existingBinding.stateId,
					});
				}
			}
		}

		await deleteRemovedBindings(
			deploymentId,
			projectId,
			"state binding",
			await db.query.projectStateBinding.findMany({
				where: {
					projectId: { eq: projectId },
				},
			}),
			new Set(Object.keys(ployConfig.state ?? {})),
			async (bindingId) => {
				await db
					.delete(tables.projectStateBinding)
					.where(eq(tables.projectStateBinding.id, bindingId));
			},
		);

		// Process file storage bindings from ploy.yaml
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

				// Find or create the binding
				const existingBinding =
					await db.query.projectFileStorageBinding.findFirst({
						where: {
							projectId: { eq: projectId },
							bindingName: { eq: bindingName },
						},
					});

				if (!existingBinding) {
					// Create the binding
					await db.insert(tables.projectFileStorageBinding).values({
						projectId,
						fileStorageId: fsRecord.id,
						bindingName,
					});

					logger.info("Created file storage binding from ploy.yaml", {
						projectId,
						fsId: fsRecord.id,
						bindingName,
					});
				} else if (existingBinding.fileStorageId !== fsRecord.id) {
					// Update the binding to point to the new file storage
					await db
						.update(tables.projectFileStorageBinding)
						.set({ fileStorageId: fsRecord.id })
						.where(eq(tables.projectFileStorageBinding.id, existingBinding.id));

					logger.info("Updated file storage binding from ploy.yaml", {
						projectId,
						fsId: fsRecord.id,
						bindingName,
						previousFsId: existingBinding.fileStorageId,
					});
				}
			}
		}

		await deleteRemovedBindings(
			deploymentId,
			projectId,
			"file storage binding",
			await db.query.projectFileStorageBinding.findMany({
				where: {
					projectId: { eq: projectId },
				},
			}),
			new Set(Object.keys(ployConfig.fs ?? {})),
			async (bindingId) => {
				await db
					.delete(tables.projectFileStorageBinding)
					.where(eq(tables.projectFileStorageBinding.id, bindingId));
			},
		);

		// Process auth configuration from ploy.yaml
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

			// Create database binding so user can query ploy_users directly
			const existingDbBinding = await db.query.projectDatabaseBinding.findFirst(
				{
					where: {
						projectId: { eq: projectId },
						bindingName: { eq: authBindingName },
					},
				},
			);

			if (!existingDbBinding) {
				await db.insert(tables.projectDatabaseBinding).values({
					projectId,
					databaseId: database.id,
					bindingName: authBindingName,
				});

				logger.info("Created database binding for auth from ploy.yaml", {
					projectId,
					databaseId: database.id,
					bindingName: authBindingName,
				});
			} else if (existingDbBinding.databaseId !== database.id) {
				await db
					.update(tables.projectDatabaseBinding)
					.set({ databaseId: database.id })
					.where(eq(tables.projectDatabaseBinding.id, existingDbBinding.id));

				logger.info("Updated database binding for auth from ploy.yaml", {
					projectId,
					databaseId: database.id,
					bindingName: authBindingName,
				});
			}

			// Find or create auth binding
			const existingAuthBinding = await db.query.projectAuthBinding.findFirst({
				where: {
					projectId: { eq: projectId },
				},
			});

			if (!existingAuthBinding) {
				// Generate a secure JWT secret for this project
				const jwtSecret = crypto.randomBytes(32).toString("hex");

				await db.insert(tables.projectAuthBinding).values({
					projectId,
					databaseId: database.id,
					bindingName: authBindingName,
					jwtSecret,
				});

				logger.info("Created auth binding from ploy.yaml", {
					projectId,
					databaseId: database.id,
					bindingName: authBindingName,
				});

				// Initialize auth schema in the database
				const dbServiceUrl = process.env.DB_URL;
				if (dbServiceUrl) {
					try {
						await initializeAuthSchema(database.id, dbServiceUrl);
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
			} else if (existingAuthBinding.databaseId !== database.id) {
				// Update existing auth binding
				await db
					.update(tables.projectAuthBinding)
					.set({
						databaseId: database.id,
						bindingName: authBindingName,
					})
					.where(eq(tables.projectAuthBinding.id, existingAuthBinding.id));

				logger.info("Updated auth binding from ploy.yaml", {
					projectId,
					databaseId: database.id,
					bindingName: authBindingName,
				});
			}
		}

		await deleteRemovedBindings(
			deploymentId,
			projectId,
			"auth binding",
			await db.query.projectAuthBinding.findMany({
				where: {
					projectId: { eq: projectId },
				},
			}),
			new Set(ployConfig.auth ? [ployConfig.auth.binding] : []),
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

	logger.info("Build successful, starting upload", {
		repositoryId,
		outputDir: buildResult.outputDir,
	});

	await db
		.update(tables.deployment)
		.set({
			status: DeploymentStatus.UPLOADING,
		})
		.where(eq(tables.deployment.id, deploymentId));

	const uploadResult = await uploadToS3(
		buildResult.outputDir,
		projectId,
		deploymentId,
		effectiveProjectKind,
	);

	await cleanupDynamicBuildDirectory(buildResult.outputDir);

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

	await db
		.update(tables.deployment)
		.set({
			status: DeploymentStatus.SUCCESS,
			uploadedFiles: uploadResult.uploadedFiles,
			uploadDirSize: uploadResult.uploadDirSize,
			baseUrl: uploadResult.baseUrl,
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
			.where(eq(tables.deployment.id, deploymentId));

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
				errorMessage,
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
	let lockAcquired = false;
	let branchLockKey: string | null = null;
	let branchLockAcquired = false;

	try {
		// Try to acquire lock for this deployment
		lockAcquired = await acquireLock(lockKey);
		if (!lockAcquired) {
			logger.info("Deployment is already being processed by another worker", {
				deploymentId,
			});
			return;
		}

		logger.info("Lock acquired for deployment", { deploymentId });

		runningDeployments.set(deploymentId, {
			deploymentId,
			lockKey,
			branchLockKey: null,
		});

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

		// Acquire branch-based lock to ensure sequential processing per branch.
		// When clearCache is requested we use a project-scoped key instead of a
		// branch-scoped key so that builds on ALL branches of the project are
		// serialised, preventing a concurrent branch build from reading the shared
		// build directory while we are deleting it.
		branchLockKey = deployment.clearCache
			? `deployment:project:${deployment.project.id}`
			: `deployment:branch:${deployment.project.id}:${deployment.branch}`;
		logger.info("Attempting to acquire branch lock", {
			branchLockKey,
			branch: deployment.branch,
			projectId: deployment.project.id,
			clearCache: deployment.clearCache,
		});

		// Wait for branch lock to become available with exponential backoff
		const startWaitTime = Date.now();
		let retryDelay = BRANCH_LOCK_INITIAL_RETRY_DELAY_MS;
		while (!branchLockAcquired) {
			branchLockAcquired = await acquireLock(branchLockKey);
			if (branchLockAcquired) {
				logger.info("Branch lock acquired", {
					branchLockKey,
					branch: deployment.branch,
					projectId: deployment.project.id,
				});
				const runningDeployment = runningDeployments.get(deploymentId);
				if (runningDeployment) {
					runningDeployment.branchLockKey = branchLockKey;
				}

				// Clear the shared project build directory now that the lock is held.
				// Doing this here (rather than inside buildProject) ensures no other
				// branch build can be using the directory at the same time.
				if (deployment.clearCache) {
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

				break;
			}

			// Check if we've exceeded max wait time
			if (Date.now() - startWaitTime > BRANCH_LOCK_MAX_WAIT_MS) {
				logger.error("Timed out waiting for branch lock", {
					branchLockKey,
					branch: deployment.branch,
					projectId: deployment.project.id,
					waitTime: Date.now() - startWaitTime,
				});

				addLogEntry(
					deploymentId,
					BuildLogLevel.ERROR,
					"Deployment timed out waiting for previous deployment on the same branch to complete. Please try again.",
				);

				await db
					.update(tables.deployment)
					.set({
						status: DeploymentStatus.FAILURE,
						errorMessage:
							"Deployment timed out waiting for previous deployment on the same branch to complete",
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

			// Wait before retrying with exponential backoff
			logger.info("Branch lock not available, waiting...", {
				branchLockKey,
				branch: deployment.branch,
				projectId: deployment.project.id,
				waitTime: Date.now() - startWaitTime,
				retryDelay,
			});
			await new Promise<void>((resolve) => {
				setTimeout(() => {
					resolve();
				}, retryDelay);
			});

			// Exponential backoff: double the delay, but cap at max
			retryDelay = Math.min(retryDelay * 2, BRANCH_LOCK_MAX_RETRY_DELAY_MS);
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
					errorMessage:
						"No GitHub token found. Please reconnect your GitHub account.",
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
			.where(eq(tables.deployment.id, deploymentId));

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

		// Count files
		await countRepositoryFiles(repositoryId, deploymentId, commitSha);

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
		if (branchLockAcquired && branchLockKey) {
			try {
				await releaseLock(branchLockKey);
				logger.info("Branch lock released after successful deployment", {
					branchLockKey,
				});
				branchLockAcquired = false;
			} catch (lockError) {
				logger.error(
					"Failed to release branch lock after successful deployment",
					lockError instanceof Error ? lockError : new Error(String(lockError)),
				);
			}
		}

		// Update aggregated commit status (considers all projects for this commit)
		await updateAggregatedCommitStatus(
			octokit,
			owner,
			repo,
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
		const errorMessage = error instanceof Error ? error.message : String(error);
		const errorStack = error instanceof Error ? error.stack : undefined;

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

			// Ensure deployment is marked as failure when commit status update fails
			try {
				await db
					.update(tables.deployment)
					.set({
						status: DeploymentStatus.FAILURE,
						errorMessage,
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

				logger.info(
					"Deployment marked as failure after commit status update failure",
					{
						deploymentId,
						repositoryId,
					},
				);
			} catch (dbError) {
				logger.error(
					"Failed to mark deployment as failure",
					dbError instanceof Error ? dbError : new Error(String(dbError)),
				);
			}
		}

		throw error;
	} finally {
		runningDeployments.delete(deploymentId);

		// Always release the branch lock first if it was acquired
		if (branchLockAcquired && branchLockKey) {
			try {
				await releaseLock(branchLockKey);
				logger.info("Branch lock released", { branchLockKey });
			} catch (lockError) {
				logger.error(
					"Failed to release branch lock",
					lockError instanceof Error ? lockError : new Error(String(lockError)),
				);
			}
		}

		// Always release the deployment lock if it was acquired
		if (lockAcquired) {
			try {
				await releaseLock(lockKey);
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
		const deployments = await db.query.deployment.findMany({
			where: {
				status: { eq: DeploymentStatus.PENDING },
			},
			orderBy: (deployment, { asc }) => [asc(deployment.createdAt)],
			limit: availableSlots,
			with: {
				project: {
					with: {
						repository: true,
					},
				},
			},
		});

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
