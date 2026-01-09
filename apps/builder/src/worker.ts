import { Octokit } from "@octokit/rest";

import { closeRedisClient } from "@meetploy/cache";
import {
	and,
	closeCachedDatabase,
	closeDatabase,
	db,
	DeploymentStatus,
	eq,
	getGitHubAppInstallationToken,
	getGitHubToken,
	inArray,
	lt,
	ProjectKind,
	tables,
} from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { constructPloyUrls, getUiUrl } from "@meetploy/shared";
import { createOrUpdateConsolidatedPrComment } from "@meetploy/tools";

import {
	buildProject,
	cleanupDynamicBuildDirectory,
} from "./services/build.js";
import { mapKindToProjectKind } from "./services/ploy-config.js";
import { uploadToS3 } from "./services/upload.js";
import { killAllActiveProcesses } from "./utils/exec-stream.js";
import {
	startLogQueueProcessor,
	stopLogQueueProcessor,
} from "./utils/log-queue-processor.js";

import type { ProjectDeploymentInfo } from "@meetploy/tools";

function createOctokit(auth: string): Octokit {
	return new Octokit({
		auth,
		log: {
			debug: () => {},
			info: () => {},
			warn: (message: string) => logger.warn(message),
			error: (message: string) => {
				if (message.includes("404")) {
					logger.warn(message);
				} else {
					logger.error(message);
				}
			},
		},
	});
}

// Deployment timeout configuration (in minutes)
const DEPLOYMENT_TIMEOUT_MINUTES =
	process.env.NODE_ENV === "production" ? 10 : 2;
const PENDING_DEPLOYMENT_TIMEOUT_HOURS = 24;

// Max concurrent deployments configuration
const MAX_CONCURRENT_DEPLOYMENTS = process.env.MAX_CONCURRENT_DEPLOYMENTS
	? parseInt(process.env.MAX_CONCURRENT_DEPLOYMENTS, 10)
	: 3;

const BRANCH_LOCK_MAX_WAIT_MS = 60 * 60 * 1000; // 1 hour
const BRANCH_LOCK_INITIAL_RETRY_DELAY_MS = 5000; // 5 seconds
const BRANCH_LOCK_MAX_RETRY_DELAY_MS = 60000; // 60 seconds

interface DeploymentJob {
	repositoryId: string;
	commitSha: string;
	deploymentId: string;
	commits?: any[];
}

async function createCommitStatus(
	octokit: Octokit,
	owner: string,
	repo: string,
	sha: string,
	state: "pending" | "success" | "failure" | "error",
	description: string,
	targetUrl?: string,
): Promise<void> {
	try {
		await octokit.rest.repos.createCommitStatus({
			owner,
			repo,
			sha,
			state,
			context: "Ploy",
			description,
			...(targetUrl && { target_url: targetUrl }),
		});

		logger.info("Created commit status", {
			owner,
			repo,
			sha,
			state,
			description,
			targetUrl,
		});
	} catch (error) {
		logger.error(
			"Failed to create commit status",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}

async function updateAggregatedCommitStatus(
	octokit: Octokit,
	owner: string,
	repo: string,
	commitSha: string,
	branch: string,
	targetUrl?: string,
): Promise<void> {
	try {
		// Find all deployments for this commit across all projects
		const deployments = await db.query.deployment.findMany({
			where: {
				commitSha: { eq: commitSha },
				branch: { eq: branch },
			},
		});

		if (deployments.length === 0) {
			logger.debug("No deployments found for aggregated commit status", {
				commitSha,
				branch,
			});
			return;
		}

		// Determine aggregate status based on all deployments
		const allSuccess = deployments.every(
			(d) => d.status === DeploymentStatus.SUCCESS,
		);
		const anyFailure = deployments.some(
			(d) => d.status === DeploymentStatus.FAILURE,
		);
		const allCompleted = deployments.every(
			(d) =>
				d.status === DeploymentStatus.SUCCESS ||
				d.status === DeploymentStatus.FAILURE,
		);

		let state: "pending" | "success" | "failure";
		let description: string;

		if (allSuccess) {
			state = "success";
			description =
				deployments.length === 1
					? "Project deployed successfully"
					: `All ${deployments.length} projects deployed successfully`;
		} else if (anyFailure && allCompleted) {
			state = "failure";
			const failedCount = deployments.filter(
				(d) => d.status === DeploymentStatus.FAILURE,
			).length;
			description =
				deployments.length === 1
					? "Deployment failed"
					: `${failedCount} of ${deployments.length} deployments failed`;
		} else {
			// Still pending - some deployments are in progress
			state = "pending";
			const completedCount = deployments.filter(
				(d) =>
					d.status === DeploymentStatus.SUCCESS ||
					d.status === DeploymentStatus.FAILURE,
			).length;
			description =
				deployments.length === 1
					? "Building documentation..."
					: `Deploying ${deployments.length} project(s)... (${completedCount}/${deployments.length} complete)`;
		}

		await createCommitStatus(
			octokit,
			owner,
			repo,
			commitSha,
			state,
			description,
			targetUrl,
		);

		logger.info("Updated aggregated commit status", {
			owner,
			repo,
			commitSha,
			state,
			description,
			deploymentCount: deployments.length,
		});
	} catch (error) {
		logger.error(
			"Failed to update aggregated commit status",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

async function updateConsolidatedPrCommentForCommit(
	appOctokit: Octokit,
	repositoryId: string,
	commitSha: string,
	branch: string,
): Promise<void> {
	try {
		// Get repository info
		const [repository] = await db
			.select()
			.from(tables.repository)
			.where(eq(tables.repository.id, repositoryId))
			.limit(1);

		if (!repository) {
			logger.warn("Repository not found for PR comment update", {
				repositoryId,
			});
			return;
		}

		const [owner, repo] = repository.fullName.split("/");

		// Find all deployments for this commit across all projects
		const deployments = await db.query.deployment.findMany({
			where: {
				commitSha: { eq: commitSha },
				branch: { eq: branch },
			},
			with: {
				project: true,
			},
		});

		if (deployments.length === 0) {
			logger.debug("No deployments found for PR comment update", {
				repositoryId,
				commitSha,
				branch,
			});
			return;
		}

		// Check if any deployment has a PR number
		const prNumber = deployments.find((d) => d.prNumber)?.prNumber;
		if (!prNumber) {
			logger.debug("No PR number found for deployments", {
				repositoryId,
				commitSha,
				branch,
			});
			return;
		}

		// Build project deployment info array
		const customDomainSuffix = process.env.CUSTOM_DOMAIN || "ploy.localtest.me";
		const shortCommitSha = commitSha.substring(0, 7);
		const uiUrl = getUiUrl(logger);

		const projectDeployments: ProjectDeploymentInfo[] = deployments
			.filter((d) => d.project && d.project.deploymentUrl) // Only include projects with deployment URLs
			.map((d) => {
				// TypeScript now knows project is not null due to filter above
				const project = d.project!;
				const branchPreviewUrl = `${project.deploymentUrl}---${d.sanitizedBranch}.${customDomainSuffix}`;
				const shaPreviewUrl = `${project.deploymentUrl}--${shortCommitSha}.${customDomainSuffix}`;
				const deploymentPageUrl = `${uiUrl}/dashboard/${project.organizationId}/${project.id}/deployments/${d.id}`;

				let state: "pending" | "success" | "failure";
				if (d.status === DeploymentStatus.SUCCESS) {
					state = "success";
				} else if (d.status === DeploymentStatus.FAILURE) {
					state = "failure";
				} else {
					state = "pending";
				}

				return {
					projectName: project.name,
					state,
					branchPreviewUrl,
					shaPreviewUrl,
					deploymentPageUrl,
					deploymentId: d.id,
				};
			});

		if (projectDeployments.length === 0) {
			logger.warn("No valid project deployments found for PR comment", {
				repositoryId,
				commitSha,
				branch,
			});
			return;
		}

		// Update the consolidated PR comment
		await createOrUpdateConsolidatedPrComment(
			appOctokit,
			owner,
			repo,
			prNumber,
			repositoryId,
			branch,
			commitSha,
			projectDeployments,
		);

		logger.info("Updated consolidated PR comment", {
			repositoryId,
			commitSha,
			branch,
			prNumber,
			projectCount: projectDeployments.length,
		});
	} catch (error) {
		logger.error(
			"Failed to update consolidated PR comment",
			error instanceof Error ? error : new Error(String(error)),
		);
		// Don't throw - PR comment update failures shouldn't fail the deployment
	}
}

async function createGitHubDeployment(
	octokit: Octokit,
	owner: string,
	repo: string,
	sha: string,
	branch: string,
	isProduction: boolean,
	deploymentUrl: string,
): Promise<number | null> {
	try {
		const baseEnvironment = isProduction ? "production" : "preview";
		const environment = `${deploymentUrl}--${baseEnvironment}`;

		const { data: deployment } = await octokit.rest.repos.createDeployment({
			owner,
			repo,
			ref: sha,
			environment,
			auto_merge: false,
			required_contexts: [],
			description: `Deploy ${branch} to ${baseEnvironment}`,
		});

		if ("id" in deployment) {
			logger.info("Created GitHub deployment", {
				owner,
				repo,
				sha,
				branch,
				environment,
				deploymentId: deployment.id,
			});

			return deployment.id;
		}

		logger.warn("GitHub deployment creation returned unexpected response", {
			owner,
			repo,
			sha,
			branch,
			environment,
			response: deployment,
		});
		return null;
	} catch (error) {
		logger.error(
			"Failed to create GitHub deployment",
			error instanceof Error ? error : new Error(String(error)),
		);
		return null;
	}
}

async function updateGitHubDeploymentStatus(
	octokit: Octokit,
	owner: string,
	repo: string,
	deploymentId: number,
	state: "pending" | "success" | "failure" | "error",
	environmentUrl?: string,
	description?: string,
): Promise<void> {
	try {
		await octokit.rest.repos.createDeploymentStatus({
			owner,
			repo,
			deployment_id: deploymentId,
			state,
			...(environmentUrl && { environment_url: environmentUrl }),
			...(description && { description }),
		});

		logger.info("Updated GitHub deployment status", {
			owner,
			repo,
			deploymentId,
			state,
			environmentUrl,
			description,
		});
	} catch (error) {
		logger.error(
			"Failed to update GitHub deployment status",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

async function getDeploymentEnvironmentUrl(
	projectId: string,
	commitSha: string,
	branch: string,
	defaultBranch: string,
	baseDeploymentUrl: string,
): Promise<string> {
	const customDomainSuffix = process.env.CUSTOM_DOMAIN || "ploy.localtest.me";
	const isProduction = branch === defaultBranch;

	if (isProduction) {
		const customDomain = await db.query.customDomain.findFirst({
			where: {
				projectId: { eq: projectId },
				branch: { eq: branch },
				verified: { eq: true },
			},
		});

		if (customDomain) {
			return `https://${customDomain.domain}`;
		}

		return `https://${baseDeploymentUrl}.${customDomainSuffix}`;
	}

	const shortCommitSha = commitSha.substring(0, 7);
	return `https://${baseDeploymentUrl}--${shortCommitSha}.${customDomainSuffix}`;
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

	const basePath = project.base || undefined;
	const isMonorepo = project.monorepo;
	const baseDirectory = project.baseDirectory || undefined;
	const installBase = project.installBase || undefined;
	const buildCommandInInstallBase = project.buildCommandInInstallBase || false;

	// Get build settings from database (ploy.yaml will override these during build)
	const customBuildCommand = project.buildCommand || undefined;
	const customOutDir = project.outputDirectory || undefined;

	// Fetch environment variables for the project
	const environmentVariablesRecords =
		await db.query.environmentVariable.findMany({
			where: {
				projectId: {
					eq: projectId,
				},
			},
		});

	const userEnvironmentVariables = environmentVariablesRecords.reduce(
		(acc, variable) => {
			acc[variable.key] = variable.value;
			return acc;
		},
		{} as Record<string, string>,
	);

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
	const customDomainSuffix = process.env.CUSTOM_DOMAIN || "ploy.localtest.me";
	const { shaUrl, branchUrl, previewUrl } = constructPloyUrls(
		project.deploymentUrl,
		deployment.commitSha,
		deployment.branch,
		customDomainSuffix,
		customDomainRecord?.domain,
	);

	// Enrich environment variables with PLOY URLs
	const environmentVariables = {
		...userEnvironmentVariables,
		PLOY_URL_SHA_URL: shaUrl,
		PLOY_BRANCH_URL: branchUrl,
		PLOY_PREVIEW_URL: previewUrl,
	};

	logger.info("Fetched environment variables for deployment", {
		projectId,
		count: Object.keys(userEnvironmentVariables).length,
		ployUrlsAdded: 3,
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

		throw new Error(`Build failed: ${buildResult.error}`);
	}

	// Process ploy.yaml config after successful build
	const ployConfig = buildResult.ployConfig;
	let effectiveProjectKind = projectKind;

	if (ployConfig) {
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

		// Process database bindings from ploy.yaml
		if (ployConfig.db) {
			logger.info("Processing database bindings from ploy.yaml", {
				bindings: Object.keys(ployConfig.db),
			});

			for (const [bindingName, dbName] of Object.entries(ployConfig.db)) {
				// Find or create the database in the organization
				let database = await db.query.database.findFirst({
					where: {
						organizationId: project.organizationId,
						name: dbName,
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
							projectId,
							bindingName,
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

		// Process queue bindings from ploy.yaml
		if (ployConfig.queue) {
			logger.info("Processing queue bindings from ploy.yaml", {
				bindings: Object.keys(ployConfig.queue),
			});

			for (const [bindingName, queueName] of Object.entries(ployConfig.queue)) {
				// Find or create the queue in the organization
				let queue = await db.query.queue.findFirst({
					where: {
						organizationId: project.organizationId,
						name: queueName,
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
						projectId,
						bindingName,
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

		// Process workflow bindings from ploy.yaml
		if (ployConfig.workflow) {
			logger.info("Processing workflow bindings from ploy.yaml", {
				bindings: Object.keys(ployConfig.workflow),
			});

			for (const [bindingName, workflowName] of Object.entries(
				ployConfig.workflow,
			)) {
				// Find or create the workflow in the organization
				let workflow = await db.query.workflow.findFirst({
					where: {
						organizationId: project.organizationId,
						name: workflowName,
					},
				});

				if (!workflow) {
					// Auto-create the workflow
					const [newWorkflow] = await db
						.insert(tables.workflow)
						.values({
							name: workflowName,
							organizationId: project.organizationId,
						})
						.returning();

					workflow = newWorkflow;
					logger.info("Auto-created workflow from ploy.yaml", {
						workflowId: workflow.id,
						name: workflowName,
						organizationId: project.organizationId,
					});
				}

				// Find or create the binding
				const existingBinding = await db.query.projectWorkflowBinding.findFirst(
					{
						where: {
							projectId,
							bindingName,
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

		throw new Error(`Upload failed: ${uploadResult.error}`);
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
			return 0;
		}

		// Get GitHub token for the user
		const token = await getGitHubToken(repository.userId);
		if (!token) {
			logger.error("No GitHub token found for user", {
				userId: repository.userId,
				repositoryId,
			});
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

		logger.info("Found documentation files", {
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
		logger.error(
			`Failed to count files for repository ${repositoryId}`,
			error instanceof Error ? error : new Error(String(error)),
		);

		// Update deployment with error
		await db
			.update(tables.deployment)
			.set({
				status: DeploymentStatus.FAILURE,
				errorMessage: error instanceof Error ? error.message : String(error),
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

async function processDeploymentJob(job: DeploymentJob): Promise<void> {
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
			return;
		}

		// Acquire branch-based lock to ensure sequential processing per branch
		branchLockKey = `deployment:branch:${deployment.project.id}:${deployment.branch}`;
		logger.info("Attempting to acquire branch lock", {
			branchLockKey,
			branch: deployment.branch,
			projectId: deployment.project.id,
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
				setTimeout(() => resolve(), retryDelay);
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
			environmentUrl,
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
				"Building documentation...",
			);
		}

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
			environmentUrl,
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
		logger.error(
			"Deployment job processing failed",
			error instanceof Error ? error : new Error(String(error)),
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

					// Extract error message and truncate if needed (GitHub limit is 140 chars)
					const errorMessage =
						error instanceof Error ? error.message : String(error);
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
							environmentUrl,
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
						errorMessage:
							error instanceof Error ? error.message : String(error),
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

export function hasErrorCode(error: unknown): error is { code: string } {
	return (
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof (error as any).code === "string"
	);
}

export async function acquireLock(key: string): Promise<boolean> {
	const lockExpiry = new Date(
		Date.now() - DEPLOYMENT_TIMEOUT_MINUTES * 60 * 1000,
	);

	try {
		await db.transaction(async (tx) => {
			// First, delete any expired locks with the same key
			await tx
				.delete(tables.lock)
				.where(
					and(eq(tables.lock.key, key), lt(tables.lock.updatedAt, lockExpiry)),
				);

			// Then try to insert the new lock
			try {
				await tx.insert(tables.lock).values({
					key,
				});
			} catch (insertError) {
				// If the insert failed due to a unique constraint violation within the transaction,
				// another process holds the lock - throw a special error to be caught outside
				const actualError = (insertError as any)?.cause || insertError;
				if (hasErrorCode(actualError) && actualError.code === "23505") {
					throw new Error("LOCK_EXISTS");
				}
				throw insertError;
			}
		});

		return true;
	} catch (error) {
		// If we threw our special error, return false
		if (error instanceof Error && error.message === "LOCK_EXISTS") {
			return false;
		}
		// Re-throw unexpected errors so they can be handled upstream
		throw error;
	}
}

export async function releaseLock(key: string): Promise<void> {
	await db.delete(tables.lock).where(eq(tables.lock.key, key));
}

export async function checkDeploymentTimeouts(): Promise<void> {
	try {
		const now = new Date();
		const basicTimeout = new Date(
			now.getTime() - DEPLOYMENT_TIMEOUT_MINUTES * 60 * 1000,
		);
		const scheduleTimeout = new Date(
			now.getTime() - PENDING_DEPLOYMENT_TIMEOUT_HOURS * 60 * 60 * 1000,
		);

		const buildingDeployments = await db
			.select()
			.from(tables.deployment)
			.where(
				and(
					inArray(tables.deployment.status, [
						DeploymentStatus.SYNCING,
						DeploymentStatus.BUILDING,
						DeploymentStatus.UPLOADING,
					]),
					lt(tables.deployment.createdAt, basicTimeout),
				),
			);

		const pendingDeployments = await db
			.select()
			.from(tables.deployment)
			.where(
				and(
					eq(tables.deployment.status, DeploymentStatus.PENDING),
					lt(tables.deployment.createdAt, scheduleTimeout),
				),
			);

		const timedOutDeployments = [...buildingDeployments, ...pendingDeployments];

		if (timedOutDeployments.length === 0) {
			return;
		}

		logger.info("Found timed out deployments", {
			count: timedOutDeployments.length,
		});

		for (const deployment of timedOutDeployments) {
			const timeoutDuration =
				deployment.status === DeploymentStatus.PENDING
					? "24 hours"
					: deployment.status === DeploymentStatus.SYNCING ||
						  deployment.status === DeploymentStatus.BUILDING ||
						  deployment.status === DeploymentStatus.UPLOADING
						? "20 minutes"
						: "an unknown period";

			await db
				.update(tables.deployment)
				.set({
					status: DeploymentStatus.TIMEOUT,
					errorMessage: `Deployment timed out after ${timeoutDuration}`,
					completedAt: now,
				})
				.where(
					and(
						eq(tables.deployment.id, deployment.id),
						inArray(tables.deployment.status, [
							DeploymentStatus.SYNCING,
							DeploymentStatus.BUILDING,
							DeploymentStatus.UPLOADING,
							DeploymentStatus.PENDING,
						]),
					),
				);

			logger.info("Marked deployment as timed out", {
				deploymentId: deployment.id,
				status: deployment.status,
			});

			// Release branch lock for timed out deployment if it exists
			try {
				const branchLockKey = `deployment:branch:${deployment.projectId}:${deployment.branch}`;
				await releaseLock(branchLockKey);
				logger.info("Released branch lock for timed out deployment", {
					deploymentId: deployment.id,
					branchLockKey,
				});
			} catch (error) {
				// Lock may not exist, which is fine, but log unexpected errors at warn level
				const isLockNotFound =
					error &&
					typeof error === "object" &&
					"message" in error &&
					typeof (error as any).message === "string" &&
					((error as any).message.includes("lock not found") ||
						(error as any).message.includes("does not exist"));
				if (isLockNotFound) {
					logger.debug(
						"Could not release branch lock for timed out deployment (lock not found)",
						{
							deploymentId: deployment.id,
						},
					);
				} else {
					logger.warn(
						"Unexpected error releasing branch lock for timed out deployment",
						{
							deploymentId: deployment.id,
							error: error instanceof Error ? error : new Error(String(error)),
						},
					);
				}
			}

			// Release deployment lock for timed out deployment if it exists
			try {
				const deploymentLockKey = `deployment:${deployment.id}`;
				await releaseLock(deploymentLockKey);
				logger.info("Released deployment lock for timed out deployment", {
					deploymentId: deployment.id,
					deploymentLockKey,
				});
			} catch (error) {
				// Lock may not exist, which is fine, but log unexpected errors at warn level
				const isLockNotFound =
					error &&
					typeof error === "object" &&
					"message" in error &&
					typeof (error as any).message === "string" &&
					((error as any).message.includes("lock not found") ||
						(error as any).message.includes("does not exist"));
				if (isLockNotFound) {
					logger.debug(
						"Could not release deployment lock for timed out deployment (lock not found)",
						{
							deploymentId: deployment.id,
						},
					);
				} else {
					logger.warn(
						"Unexpected error releasing deployment lock for timed out deployment",
						{
							deploymentId: deployment.id,
							error: error instanceof Error ? error : new Error(String(error)),
						},
					);
				}
			}
		}
	} catch (error) {
		logger.error(
			"Error checking deployment timeouts",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

export async function processPendingDeployments(): Promise<void> {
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
		Promise.all(promises);
	} catch (error) {
		logger.error(
			"Error in processPendingDeployments",
			error instanceof Error ? error : new Error(String(error)),
		);
	}
}

let isWorkerRunning = false;
let shouldStop = false;
let isShuttingDown = false;

export function getIsShuttingDown(): boolean {
	return isShuttingDown;
}
let minutelyIntervalId: NodeJS.Timeout | null = null;
let aggregatedIntervalId: NodeJS.Timeout | null = null;
let timeoutCheckIntervalId: NodeJS.Timeout | null = null;

interface RunningDeployment {
	deploymentId: string;
	lockKey: string;
	branchLockKey: string | null;
}

const runningDeployments = new Map<string, RunningDeployment>();

class Semaphore {
	private permits: number;
	private waiting: Array<() => void> = [];

	public constructor(permits: number) {
		this.permits = permits;
	}

	public async acquire(): Promise<void> {
		if (this.permits > 0) {
			this.permits--;
			return;
		}

		return await new Promise<void>((resolve) => {
			this.waiting.push(resolve);
		});
	}

	public release(): void {
		const nextResolve = this.waiting.shift();
		if (nextResolve) {
			nextResolve();
		} else {
			this.permits++;
		}
	}

	public getAvailablePermits(): number {
		return this.permits;
	}
}

let deploymentSemaphore: Semaphore | null = null;

async function cancelRunningBuilds(): Promise<void> {
	logger.info("Cancelling all running builds", {
		count: runningDeployments.size,
	});

	isShuttingDown = true;
	killAllActiveProcesses();

	const deploymentsToCancel = Array.from(runningDeployments.values());

	for (const deployment of deploymentsToCancel) {
		try {
			logger.info("Cancelling deployment", {
				deploymentId: deployment.deploymentId,
			});

			await db
				.update(tables.deployment)
				.set({
					status: DeploymentStatus.PENDING,
				})
				.where(eq(tables.deployment.id, deployment.deploymentId));

			if (deployment.branchLockKey) {
				try {
					await releaseLock(deployment.branchLockKey);
					logger.info("Released branch lock for cancelled deployment", {
						deploymentId: deployment.deploymentId,
						branchLockKey: deployment.branchLockKey,
					});
				} catch (error) {
					logger.error(
						"Failed to release branch lock for cancelled deployment",
						error instanceof Error ? error : new Error(String(error)),
					);
				}
			}

			try {
				await releaseLock(deployment.lockKey);
				logger.info("Released deployment lock for cancelled deployment", {
					deploymentId: deployment.deploymentId,
					lockKey: deployment.lockKey,
				});
			} catch (error) {
				logger.error(
					"Failed to release deployment lock for cancelled deployment",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
		} catch (error) {
			logger.error(
				"Failed to cancel deployment",
				error instanceof Error ? error : new Error(String(error)),
			);
		}
	}

	runningDeployments.clear();

	logger.info("All running builds cancelled");
}

export async function startWorker() {
	if (isWorkerRunning) {
		logger.info("Worker is already running");
		return;
	}

	isWorkerRunning = true;
	shouldStop = false;
	deploymentSemaphore = new Semaphore(MAX_CONCURRENT_DEPLOYMENTS);
	logger.info("Starting worker application...", {
		maxConcurrentDeployments: MAX_CONCURRENT_DEPLOYMENTS,
	});

	try {
		await checkDeploymentTimeouts();
		logger.info("Initial timeout check completed successfully");
	} catch (error) {
		logger.error(
			"Initial timeout check failed",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

	timeoutCheckIntervalId = setInterval(() => {
		checkDeploymentTimeouts().catch((error) => {
			logger.error(
				"Error in timeout checker",
				error instanceof Error ? error : new Error(String(error)),
			);
		});
	}, 60000);

	logger.info("Timeout checker started");

	await startLogQueueProcessor();

	// eslint-disable-next-line no-unmodified-loop-condition
	while (!shouldStop) {
		try {
			await processPendingDeployments();

			if (!shouldStop) {
				await new Promise((resolve) => {
					setTimeout(resolve, 1000);
				});
			}
		} catch (error) {
			logger.error(
				"Error in deployment processor",
				error instanceof Error ? error : new Error(String(error)),
			);
			if (!shouldStop) {
				await new Promise((resolve) => {
					setTimeout(resolve, 5000);
				});
			}
		}
	}

	isWorkerRunning = false;
	logger.info("Worker stopped");
}

export async function stopWorker(): Promise<void> {
	if (!isWorkerRunning) {
		logger.info("Worker is not running");
		return;
	}

	logger.info("Stopping worker...");
	shouldStop = true;

	// Stop statistics calculator intervals
	if (minutelyIntervalId) {
		clearInterval(minutelyIntervalId);
		minutelyIntervalId = null;
		logger.info("Minutely history calculator stopped");
	}

	if (aggregatedIntervalId) {
		clearInterval(aggregatedIntervalId);
		aggregatedIntervalId = null;
		logger.info("Aggregated statistics calculator stopped");
	}

	if (timeoutCheckIntervalId) {
		clearInterval(timeoutCheckIntervalId);
		timeoutCheckIntervalId = null;
		logger.info("Timeout checker stopped");
	}

	try {
		await cancelRunningBuilds();
	} catch (error) {
		logger.error(
			"Error cancelling running builds",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

	const pollInterval = 100;
	const maxWaitTime = 15000; // 15 seconds timeout
	const startTime = Date.now();

	// eslint-disable-next-line no-unmodified-loop-condition
	while (isWorkerRunning) {
		if (Date.now() - startTime > maxWaitTime) {
			logger.warn("Worker stop timeout exceeded, forcing shutdown");
			break;
		}
		await new Promise((resolve) => {
			setTimeout(resolve, pollInterval);
		});
	}

	// Reset semaphore
	deploymentSemaphore = null;

	// Stop log queue processor and flush remaining logs
	try {
		await stopLogQueueProcessor();
	} catch (error) {
		logger.error(
			"Error stopping log queue processor",
			error instanceof Error ? error : new Error(String(error)),
		);
	}

	// Close database and Redis connections
	try {
		await Promise.all([
			closeDatabase(),
			closeCachedDatabase(),
			closeRedisClient(),
		]);
		logger.info("All connections closed successfully");
	} catch (error) {
		logger.error(
			"Error closing connections",
			error instanceof Error ? error : new Error(String(error)),
		);
		// Don't throw here to allow graceful shutdown to continue
	}

	logger.info("Worker stopped gracefully");
}
