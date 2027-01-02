/* eslint-disable no-console */
import { exec, spawn, type ChildProcess } from "child_process";
import { rm } from "fs/promises";
import { join } from "path";
import { promisify } from "util";

import { expect } from "vitest";

import {
	db,
	EnvironmentVariableKind,
	eq,
	OrganizationPlan,
	tables,
	RepositoryProvider,
} from "../../packages/db/src/index.js";
import { authSchemaSql } from "../../packages/tools/src/auth/schema.js";
import {
	loadDotEnvSync,
	readAndValidatePloyConfig,
	resolveAgentSDKBindings,
} from "../../packages/tools/src/ploy-config.js";

const execAsync = promisify(exec);

export interface ServiceConfig {
	filter: string;
	cwd: string;
	env?: Record<string, string>;
	logPrefix: string;
}

export interface DatabaseBinding {
	bindingName: string;
	databaseName: string;
}

export interface QueueBinding {
	bindingName: string;
	queueName: string;
	queueId?: string;
}

export interface WorkflowBinding {
	bindingName: string;
	workflowName: string;
	workflowId?: string;
}

export interface StateBinding {
	bindingName: string;
	stateName: string;
	stateId?: string;
}

export interface CacheBinding {
	bindingName: string;
	cacheName: string;
	cacheId?: string;
}

export interface FileStorageBinding {
	bindingName: string;
	fsName: string;
	fsId?: string;
}

export interface TimerBinding {
	bindingName: string;
	timerName: string;
	timerId?: string;
}

export interface AuthBinding {
	bindingName: string;
	databaseId?: string;
}

const AUTH_SCHEMA_SQL = authSchemaSql();

/**
 * Initializes the auth schema in a DB database via the DB service.
 */
async function initializeAuthSchema(
	databaseId: string,
	dbServiceUrl: string,
): Promise<void> {
	console.log(`Initializing auth schema in DB database: ${databaseId}`);

	const response = await fetch(`${dbServiceUrl}/`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			databaseId,
			method: "exec",
			query: AUTH_SCHEMA_SQL,
		}),
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(`Failed to initialize auth schema: ${errorText}`);
	}

	console.log("Auth schema initialized successfully");
}

export interface EnvironmentVariable {
	key: string;
	value: string;
}

export interface TestDatabaseConfig {
	organizationId: string;
	projectId: string;
	deploymentId: string;
	organizationName?: string;
	projectName?: string;
	projectKind?: "static" | "dynamic";
	/** Recorded by the builder. Leave out for a deployment from before that. */
	deploymentKind?: "static" | "dynamic";
	deploymentUrl: string;
	deploymentBaseUrl: string;
	branch?: string;
	commitSha?: string;
	dbBindings?: DatabaseBinding[];
	queueBindings?: QueueBinding[];
	workflowBindings?: WorkflowBinding[];
	stateBindings?: StateBinding[];
	cacheBindings?: CacheBinding[];
	fileStorageBindings?: FileStorageBinding[];
	timerBindings?: TimerBinding[];
	sandboxBindings?: { bindingName: string }[];
	// Service bindings always target the single project the harness seeds, so an
	// example's `service` entries resolve to itself.
	serviceBindings?: { bindingName: string }[];
	authBinding?: AuthBinding;
	ai?: boolean;
	environmentVariables?: EnvironmentVariable[];
}

export interface E2ETestContext {
	projectDir: string;
	distDir: string;
	repoRoot: string;
	internalProcess: ReturnType<typeof spawn> | null;
	dbProcess: ReturnType<typeof spawn> | null;
	handlerProcess: ReturnType<typeof spawn> | null;
	queueProcess: ReturnType<typeof spawn> | null;
	sandboxProcess?: ReturnType<typeof spawn> | null;
	testConfig: TestDatabaseConfig;
	/** Extra environment for the handler process (e.g. PUBLIC_PROTOCOL=https). */
	handlerEnv?: Record<string, string>;
	/** Extra environment for the internal process (e.g. WORKER_CPU_LIMIT_MS_PRO). */
	internalEnv?: Record<string, string>;
	/** Start the broker even without broker bindings (e.g. for the ISR cache). */
	startBroker?: boolean;
	/** Extra environment for the broker process (e.g. REDIS_PORT). */
	brokerEnv?: Record<string, string>;
}

export function waitForService(url: string, timeout = 30000): Promise<boolean> {
	const start = Date.now();
	return new Promise((resolve) => {
		const check = async () => {
			if (Date.now() - start >= timeout) {
				resolve(false);
				return;
			}
			try {
				const response = await fetch(url);
				if (response.ok) {
					resolve(true);
					return;
				}
			} catch {
				// Service not ready yet
			}
			setTimeout(check, 500);
		};
		check();
	});
}

/**
 * Environment every service inherits: the test process's env minus provider
 * credentials (BOAT_*), which only the sandbox service receives explicitly.
 */
function inheritedEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(
		Object.entries(process.env).filter(([key]) => !key.startsWith("BOAT_")),
	);
}

/** Provider settings forwarded to the sandbox service only. */
function boatEnv(): Record<string, string> {
	return Object.fromEntries(
		Object.entries(process.env).filter(
			(entry): entry is [string, string] =>
				entry[0].startsWith("BOAT_") && entry[1] !== undefined,
		),
	);
}

export function startService(config: ServiceConfig): ChildProcess {
	const childProcess = spawn(
		"pnpm",
		["--filter", config.filter, "run", "start"],
		{
			cwd: config.cwd,
			env: { ...inheritedEnv(), ...config.env },
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	childProcess.stdout?.on("data", (data) => {
		console.log(`${config.logPrefix} ${data.toString().trim()}`);
	});

	childProcess.stderr?.on("data", (data) => {
		console.error(`${config.logPrefix} ${data.toString().trim()}`);
	});

	return childProcess;
}

export async function stopService(process: ChildProcess | null): Promise<void> {
	if (!process) {
		return;
	}

	process.kill("SIGTERM");
	await new Promise((resolve) => {
		setTimeout(resolve, 1000);
	});

	if (!process.killed) {
		process.kill("SIGKILL");
	}
}

export function setupS3Environment(): void {
	process.env.S3_BUCKET = "ploy";
	process.env.S3_ENDPOINT = "http://localhost:9000";
	process.env.S3_REGION = "us-east-1";
	process.env.S3_ACCESS_KEY_ID = "minioadmin";
	process.env.S3_SECRET_ACCESS_KEY = "minioadmin";
}

export async function setupTestDatabase(
	config: TestDatabaseConfig,
): Promise<void> {
	await db
		.insert(tables.organization)
		.values({
			id: config.organizationId,
			name: config.organizationName || "E2E Test Organization",
			plan: OrganizationPlan.PRO,
		})
		.onConflictDoNothing();

	// Auth tests exercise production-only credentials, so seed real branch
	// metadata rather than treating a missing repository as production.
	if (config.authBinding) {
		const userId = `${config.projectId}-auth-owner`;
		await db
			.insert(tables.user)
			.values({
				id: userId,
				email: `${userId}@example.test`,
				name: "Auth E2E owner",
			})
			.onConflictDoNothing();
		await db
			.insert(tables.repository)
			.values({
				id: `${config.projectId}-auth-repository`,
				provider: RepositoryProvider.PLOY,
				storageRepoId: `${config.organizationId}/${config.projectId}`,
				userId,
				organizationId: config.organizationId,
				name: config.projectId,
				fullName: `e2e/${config.projectId}`,
				url: `https://example.test/e2e/${config.projectId}`,
				cloneUrl: `https://example.test/e2e/${config.projectId}.git`,
				defaultBranch: "main",
			})
			.onConflictDoNothing();
	}

	await db
		.insert(tables.project)
		.values({
			id: config.projectId,
			name: config.projectName || "E2E Test Project",
			organizationId: config.organizationId,
			kind: config.projectKind || "dynamic",
			repositoryId: config.authBinding
				? `${config.projectId}-auth-repository`
				: undefined,
			deploymentUrl: config.deploymentUrl,
			latestDeploymentId: config.deploymentId,
			ai: config.ai || false,
		})
		.onConflictDoUpdate({
			target: tables.project.id,
			set: {
				latestDeploymentId: config.deploymentId,
				repositoryId: config.authBinding
					? `${config.projectId}-auth-repository`
					: undefined,
				ai: config.ai || false,
			},
		});

	await db
		.insert(tables.deployment)
		.values({
			id: config.deploymentId,
			projectId: config.projectId,
			kind: config.deploymentKind,
			status: "success",
			branch: config.branch || "main",
			sanitizedBranch: config.branch || "main",
			commitSha: config.commitSha || "e2e0000000000000000000000000000000000000",
			url: `${config.deploymentUrl}--e2e0000.ploy.localtest.me`,
		})
		.onConflictDoUpdate({
			target: tables.deployment.id,
			set: {
				status: "success",
			},
		});

	// Set up database bindings if configured
	if (config.dbBindings && config.dbBindings.length > 0) {
		for (const binding of config.dbBindings) {
			// Create the database if it doesn't exist
			const databaseId = `${config.organizationId}-${binding.databaseName}`;
			await db
				.insert(tables.database)
				.values({
					id: databaseId,
					name: binding.databaseName,
					organizationId: config.organizationId,
					region: "us-central1",
				})
				.onConflictDoNothing();

			// Create the project database binding
			const bindingId = `${config.projectId}-${binding.bindingName}`;
			await db
				.insert(tables.projectDatabaseBinding)
				.values({
					id: bindingId,
					projectId: config.projectId,
					databaseId: databaseId,
					bindingName: binding.bindingName,
				})
				.onConflictDoNothing();
		}
	}

	// Set up queue bindings if configured
	if (config.queueBindings && config.queueBindings.length > 0) {
		for (const binding of config.queueBindings) {
			// Create the queue if it doesn't exist
			const queueId = `${config.organizationId}-${binding.queueName}`;
			await db
				.insert(tables.queue)
				.values({
					id: queueId,
					name: binding.queueName,
					organizationId: config.organizationId,
					maxAttempts: 3,
					visibilityTimeoutSeconds: 30,
				})
				.onConflictDoNothing();

			// Store queueId for cleanup
			binding.queueId = queueId;

			// Create the project queue binding
			const bindingId = `${config.projectId}-${binding.bindingName}`;
			await db
				.insert(tables.projectQueueBinding)
				.values({
					id: bindingId,
					projectId: config.projectId,
					queueId: queueId,
					bindingName: binding.bindingName,
				})
				.onConflictDoNothing();
		}
	}

	// Set up workflow bindings if configured
	if (config.workflowBindings && config.workflowBindings.length > 0) {
		for (const binding of config.workflowBindings) {
			// Create the workflow if it doesn't exist
			const workflowId = `${config.organizationId}-${binding.workflowName}`;
			await db
				.insert(tables.workflow)
				.values({
					id: workflowId,
					name: binding.workflowName,
					organizationId: config.organizationId,
				})
				.onConflictDoNothing();

			// Store workflowId for cleanup
			binding.workflowId = workflowId;

			// Create the project workflow binding
			const bindingId = `${config.projectId}-${binding.bindingName}`;
			await db
				.insert(tables.projectWorkflowBinding)
				.values({
					id: bindingId,
					projectId: config.projectId,
					workflowId: workflowId,
					bindingName: binding.bindingName,
				})
				.onConflictDoNothing();
		}
	}

	// Set up state bindings if configured
	if (config.stateBindings && config.stateBindings.length > 0) {
		for (const binding of config.stateBindings) {
			// Create the state resource if it doesn't exist
			const stateId = `${config.organizationId}-${binding.stateName}`;
			await db
				.insert(tables.state)
				.values({
					id: stateId,
					name: binding.stateName,
					organizationId: config.organizationId,
				})
				.onConflictDoNothing();

			// Create backing database record for usage log FK integrity
			await db
				.insert(tables.database)
				.values({
					id: stateId,
					name: binding.stateName,
					organizationId: config.organizationId,
				})
				.onConflictDoNothing();

			// Store stateId for cleanup
			binding.stateId = stateId;

			// Create the project state binding
			const bindingId = `${config.projectId}-${binding.bindingName}`;
			await db
				.insert(tables.projectStateBinding)
				.values({
					id: bindingId,
					projectId: config.projectId,
					stateId: stateId,
					bindingName: binding.bindingName,
				})
				.onConflictDoNothing();
		}
	}

	// Set up cache bindings if configured
	if (config.cacheBindings && config.cacheBindings.length > 0) {
		for (const binding of config.cacheBindings) {
			// Create the cache resource if it doesn't exist (Redis-backed, no
			// backing database record needed)
			const cacheId = `${config.organizationId}-${binding.cacheName}`;
			await db
				.insert(tables.cache)
				.values({
					id: cacheId,
					name: binding.cacheName,
					organizationId: config.organizationId,
				})
				.onConflictDoNothing();

			// Store cacheId for cleanup
			binding.cacheId = cacheId;

			// Create the project cache binding
			const bindingId = `${config.projectId}-${binding.bindingName}`;
			await db
				.insert(tables.projectCacheBinding)
				.values({
					id: bindingId,
					projectId: config.projectId,
					cacheId: cacheId,
					bindingName: binding.bindingName,
				})
				.onConflictDoNothing();
		}
	}

	// Set up file storage bindings if configured
	if (config.fileStorageBindings && config.fileStorageBindings.length > 0) {
		for (const binding of config.fileStorageBindings) {
			// Create the fileStorage resource if it doesn't exist
			const fsId = `${config.organizationId}-${binding.fsName}`;
			await db
				.insert(tables.fileStorage)
				.values({
					id: fsId,
					name: binding.fsName,
					organizationId: config.organizationId,
				})
				.onConflictDoNothing();

			// Store fsId for cleanup
			binding.fsId = fsId;

			// Create the project file storage binding
			const bindingId = `${config.projectId}-${binding.bindingName}`;
			await db
				.insert(tables.projectFileStorageBinding)
				.values({
					id: bindingId,
					projectId: config.projectId,
					fileStorageId: fsId,
					bindingName: binding.bindingName,
				})
				.onConflictDoNothing();
		}
	}

	// Set up timer bindings if configured
	if (config.timerBindings && config.timerBindings.length > 0) {
		for (const binding of config.timerBindings) {
			// Create the timer resource if it doesn't exist
			const timerId = `${config.organizationId}-${binding.timerName}`;
			await db
				.insert(tables.timer)
				.values({
					id: timerId,
					name: binding.timerName,
					organizationId: config.organizationId,
				})
				.onConflictDoNothing();

			// Store timerId for cleanup
			binding.timerId = timerId;

			// Create the project timer binding
			const bindingId = `${config.projectId}-${binding.bindingName}`;
			await db
				.insert(tables.projectTimerBinding)
				.values({
					id: bindingId,
					projectId: config.projectId,
					timerId: timerId,
					bindingName: binding.bindingName,
				})
				.onConflictDoNothing();
		}
	}

	if (config.sandboxBindings && config.sandboxBindings.length > 0) {
		for (const binding of config.sandboxBindings) {
			await db
				.insert(tables.projectSandboxBinding)
				.values({
					id: `${config.projectId}-${binding.bindingName}`,
					projectId: config.projectId,
					bindingName: binding.bindingName,
				})
				.onConflictDoNothing();
		}
	}

	if (config.serviceBindings && config.serviceBindings.length > 0) {
		for (const binding of config.serviceBindings) {
			await db
				.insert(tables.projectServiceBinding)
				.values({
					id: `${config.projectId}-${binding.bindingName}`,
					projectId: config.projectId,
					targetProjectId: config.projectId,
					bindingName: binding.bindingName,
				})
				.onConflictDoNothing();
		}
	}

	// Set up environment variables if configured
	if (config.environmentVariables && config.environmentVariables.length > 0) {
		for (const envVar of config.environmentVariables) {
			const envVarId = `${config.projectId}-${envVar.key}`;
			await db
				.insert(tables.environmentVariable)
				.values({
					id: envVarId,
					projectId: config.projectId,
					key: envVar.key,
					value: envVar.value,
					kind: EnvironmentVariableKind.PLAINTEXT,
				})
				.onConflictDoUpdate({
					target: tables.environmentVariable.id,
					set: {
						value: envVar.value,
						kind: EnvironmentVariableKind.PLAINTEXT,
					},
				});
		}
	}

	// Set up auth binding if configured
	if (config.authBinding) {
		const authDbName = config.authBinding.bindingName.toLowerCase();
		const databaseId = `${config.organizationId}-${authDbName}`;

		// Create the database for auth
		await db
			.insert(tables.database)
			.values({
				id: databaseId,
				name: authDbName,
				organizationId: config.organizationId,
				region: "us-central1",
			})
			.onConflictDoNothing();

		// Store databaseId for cleanup
		config.authBinding.databaseId = databaseId;

		// Create the database binding so auth can access the database
		const dbBindingId = `${config.projectId}-${config.authBinding.bindingName}`;
		await db
			.insert(tables.projectDatabaseBinding)
			.values({
				id: dbBindingId,
				projectId: config.projectId,
				databaseId: databaseId,
				bindingName: config.authBinding.bindingName,
			})
			.onConflictDoNothing();

		// Create the auth binding
		const authBindingId = `${config.projectId}-auth`;
		await db
			.insert(tables.projectAuthBinding)
			.values({
				id: authBindingId,
				projectId: config.projectId,
				databaseId: databaseId,
				bindingName: config.authBinding.bindingName,
				jwtSecret: "e2e-test-jwt-secret-for-testing-only",
			})
			.onConflictDoNothing();
	}
}

export async function updateOrganizationPlan(
	organizationId: string,
	plan: OrganizationPlan,
): Promise<void> {
	await db
		.update(tables.organization)
		.set({ plan })
		.where(eq(tables.organization.id, organizationId));
}

export async function cleanupTestDatabase(
	config: TestDatabaseConfig,
): Promise<void> {
	try {
		// Clean up database bindings first (due to foreign keys)
		if (config.dbBindings && config.dbBindings.length > 0) {
			for (const binding of config.dbBindings) {
				const bindingId = `${config.projectId}-${binding.bindingName}`;
				await db
					.delete(tables.projectDatabaseBinding)
					.where(eq(tables.projectDatabaseBinding.id, bindingId));

				const databaseId = `${config.organizationId}-${binding.databaseName}`;
				await db
					.delete(tables.database)
					.where(eq(tables.database.id, databaseId));
			}
		}

		// Clean up queue bindings
		if (config.queueBindings && config.queueBindings.length > 0) {
			for (const binding of config.queueBindings) {
				const bindingId = `${config.projectId}-${binding.bindingName}`;
				await db
					.delete(tables.projectQueueBinding)
					.where(eq(tables.projectQueueBinding.id, bindingId));

				if (binding.queueId) {
					// Clean up queue messages first
					await db
						.delete(tables.queueMessage)
						.where(eq(tables.queueMessage.queueId, binding.queueId));

					await db
						.delete(tables.queue)
						.where(eq(tables.queue.id, binding.queueId));
				}
			}
		}

		// Clean up workflow bindings
		if (config.workflowBindings && config.workflowBindings.length > 0) {
			for (const binding of config.workflowBindings) {
				const bindingId = `${config.projectId}-${binding.bindingName}`;
				await db
					.delete(tables.projectWorkflowBinding)
					.where(eq(tables.projectWorkflowBinding.id, bindingId));

				if (binding.workflowId) {
					// Clean up workflow executions and step executions first
					const executions = await db.query.workflowExecution.findMany({
						where: { workflowId: binding.workflowId },
					});
					for (const execution of executions) {
						await db
							.delete(tables.workflowStepExecution)
							.where(
								eq(
									tables.workflowStepExecution.workflowExecutionId,
									execution.id,
								),
							);
					}
					await db
						.delete(tables.workflowExecution)
						.where(eq(tables.workflowExecution.workflowId, binding.workflowId));

					await db
						.delete(tables.workflow)
						.where(eq(tables.workflow.id, binding.workflowId));
				}
			}
		}

		// Clean up file storage bindings
		if (config.fileStorageBindings && config.fileStorageBindings.length > 0) {
			for (const binding of config.fileStorageBindings) {
				const bindingId = `${config.projectId}-${binding.bindingName}`;
				await db
					.delete(tables.projectFileStorageBinding)
					.where(eq(tables.projectFileStorageBinding.id, bindingId));

				if (binding.fsId) {
					await db
						.delete(tables.fileStorage)
						.where(eq(tables.fileStorage.id, binding.fsId));
				}
			}
		}

		// Clean up state bindings
		if (config.stateBindings && config.stateBindings.length > 0) {
			for (const binding of config.stateBindings) {
				const bindingId = `${config.projectId}-${binding.bindingName}`;
				await db
					.delete(tables.projectStateBinding)
					.where(eq(tables.projectStateBinding.id, bindingId));

				if (binding.stateId) {
					await db
						.delete(tables.state)
						.where(eq(tables.state.id, binding.stateId));
				}
			}
		}

		// Clean up cache bindings
		if (config.cacheBindings && config.cacheBindings.length > 0) {
			for (const binding of config.cacheBindings) {
				const bindingId = `${config.projectId}-${binding.bindingName}`;
				await db
					.delete(tables.projectCacheBinding)
					.where(eq(tables.projectCacheBinding.id, bindingId));

				if (binding.cacheId) {
					await db
						.delete(tables.cache)
						.where(eq(tables.cache.id, binding.cacheId));
				}
			}
		}

		// Clean up timer bindings
		if (config.timerBindings && config.timerBindings.length > 0) {
			for (const binding of config.timerBindings) {
				const bindingId = `${config.projectId}-${binding.bindingName}`;
				await db
					.delete(tables.projectTimerBinding)
					.where(eq(tables.projectTimerBinding.id, bindingId));

				if (binding.timerId) {
					// Clean up timer entries first
					await db
						.delete(tables.timerEntry)
						.where(eq(tables.timerEntry.timerId, binding.timerId));

					await db
						.delete(tables.timer)
						.where(eq(tables.timer.id, binding.timerId));
				}
			}
		}

		// Clean up environment variables
		if (config.environmentVariables && config.environmentVariables.length > 0) {
			for (const envVar of config.environmentVariables) {
				const envVarId = `${config.projectId}-${envVar.key}`;
				await db
					.delete(tables.environmentVariable)
					.where(eq(tables.environmentVariable.id, envVarId));
			}
		}

		// Clean up auth binding
		if (config.authBinding) {
			const authBindingId = `${config.projectId}-auth`;
			await db
				.delete(tables.projectAuthBinding)
				.where(eq(tables.projectAuthBinding.id, authBindingId));

			const dbBindingId = `${config.projectId}-${config.authBinding.bindingName}`;
			await db
				.delete(tables.projectDatabaseBinding)
				.where(eq(tables.projectDatabaseBinding.id, dbBindingId));

			if (config.authBinding.databaseId) {
				await db
					.delete(tables.database)
					.where(eq(tables.database.id, config.authBinding.databaseId));
			}
		}

		await db
			.delete(tables.deployment)
			.where(eq(tables.deployment.id, config.deploymentId));
		await db
			.delete(tables.project)
			.where(eq(tables.project.id, config.projectId));
		if (config.authBinding) {
			// The fixture repository cascades from its dedicated synthetic owner.
			await db
				.delete(tables.user)
				.where(eq(tables.user.id, `${config.projectId}-auth-owner`));
		}
		await db
			.delete(tables.organization)
			.where(eq(tables.organization.id, config.organizationId));
	} catch {
		// Ignore cleanup errors
	}
}

export async function cleanupBuildArtifacts(distDir: string): Promise<void> {
	try {
		await rm(distDir, { recursive: true, force: true });
	} catch {
		// Ignore cleanup errors
	}
}

export async function killRemainingProcesses(ports: number[]): Promise<void> {
	try {
		await execAsync("pgrep -f workerd | xargs kill -9 2>/dev/null || true");
	} catch {
		// Ignore errors - process might already be dead
	}

	for (const port of ports) {
		try {
			// Only the server: this process may still hold a connection to it.
			await execAsync(
				`lsof -ti:${port} -sTCP:LISTEN | xargs kill -9 2>/dev/null || true`,
			);
		} catch {
			// Ignore errors - port might already be free
		}
	}
}

export async function waitForPortFree(
	port: number,
	timeout = 10000,
): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		try {
			const { stdout } = await execAsync(
				`lsof -ti:${port} -sTCP:LISTEN 2>/dev/null || echo ""`,
			);
			if (!stdout.trim()) {
				return true;
			}
		} catch {
			// If lsof fails, assume port is free
			return true;
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return false;
}

export function createE2EContext(options: {
	testSuiteName: string;
	projectDirname: string;
	handlerEnv?: Record<string, string>;
	internalEnv?: Record<string, string>;
	startBroker?: boolean;
	brokerEnv?: Record<string, string>;
}): E2ETestContext {
	const projectDir = options.projectDirname;
	const distDir = join(projectDir, "dist");
	const repoRoot = join(projectDir, "../..");

	const deploymentUrl = `e2e-${options.testSuiteName}`;
	const testConfig: TestDatabaseConfig = {
		organizationId: `e2e-${options.testSuiteName}-org`,
		projectId: `e2e-${options.testSuiteName}-project`,
		deploymentId: `e2e-${options.testSuiteName}-deployment`,
		deploymentUrl,
		deploymentBaseUrl: `http://${deploymentUrl}.ploy.localtest.me:8080`,
		organizationName: "E2E Test Organization",
		projectName: `E2E ${options.testSuiteName
			.split("-")
			.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
			.join(" ")}`,
		projectKind: "dynamic",
		branch: "main",
		commitSha: "e2e0000000000000000000000000000000000000",
	};

	return {
		projectDir,
		distDir,
		repoRoot,
		internalProcess: null,
		dbProcess: null,
		handlerProcess: null,
		queueProcess: null,
		testConfig,
		handlerEnv: options.handlerEnv,
		internalEnv: options.internalEnv,
		startBroker: options.startBroker,
		brokerEnv: options.brokerEnv,
	};
}

export async function setupE2EServices(ctx: E2ETestContext): Promise<void> {
	// The handler signs AI tokens (in workerd, via PLOY_AI_TOKEN_SECRET read
	// fromEnvironment) and the internal service verifies them. If the secret is
	// unset, the two sides don't reliably resolve to the same dev default, so
	// every AI request fails verification with "Invalid or expired token"
	// before llmgateway is ever called. Pin one shared value for all services
	// (startService spreads process.env into each child) so signer == verifier.
	process.env.PLOY_AI_TOKEN_SECRET ??= "e2e-ploy-ai-token-secret";

	// Clean up any leftover processes from previous test runs and wait for ports to be free
	const requiredPorts = [4003, 4004, 4005, 8080];
	console.log("Cleaning up any leftover processes from previous test runs...");
	await killRemainingProcesses(requiredPorts);

	// Wait for all ports to be free before starting services
	for (const port of requiredPorts) {
		const isFree = await waitForPortFree(port);
		if (!isFree) {
			throw new Error(
				`Port ${port} is still in use after cleanup. Cannot start services.`,
			);
		}
	}
	console.log("All ports are free, proceeding with service startup...");

	// Parse ploy.yaml to get database and queue bindings automatically
	const rawPloyConfig = await readAndValidatePloyConfig(ctx.projectDir);
	const ployConfig = rawPloyConfig
		? resolveAgentSDKBindings(rawPloyConfig)
		: null;
	if (ployConfig?.db) {
		ctx.testConfig.dbBindings = Object.entries(ployConfig.db).map(
			([bindingName, databaseName]) => ({
				bindingName,
				databaseName,
			}),
		);
		console.log(
			`Found database bindings in ploy.yaml: ${JSON.stringify(ctx.testConfig.dbBindings)}`,
		);
	}

	if (ployConfig?.queue) {
		ctx.testConfig.queueBindings = Object.entries(ployConfig.queue).map(
			([bindingName, queueName]) => ({
				bindingName,
				queueName,
			}),
		);
		console.log(
			`Found queue bindings in ploy.yaml: ${JSON.stringify(ctx.testConfig.queueBindings)}`,
		);
	}

	if (ployConfig?.workflow) {
		ctx.testConfig.workflowBindings = Object.entries(ployConfig.workflow).map(
			([bindingName, workflowName]) => ({
				bindingName,
				workflowName,
			}),
		);
		console.log(
			`Found workflow bindings in ploy.yaml: ${JSON.stringify(ctx.testConfig.workflowBindings)}`,
		);
	}

	if (ployConfig?.state) {
		ctx.testConfig.stateBindings = Object.entries(ployConfig.state).map(
			([bindingName, stateName]) => ({
				bindingName,
				stateName,
			}),
		);
		console.log(
			`Found state bindings in ploy.yaml: ${JSON.stringify(ctx.testConfig.stateBindings)}`,
		);
	}

	if (ployConfig?.cache) {
		ctx.testConfig.cacheBindings = Object.entries(ployConfig.cache).map(
			([bindingName, cacheName]) => ({
				bindingName,
				cacheName,
			}),
		);
		console.log(
			`Found cache bindings in ploy.yaml: ${JSON.stringify(ctx.testConfig.cacheBindings)}`,
		);
	}

	if (ployConfig?.fs) {
		ctx.testConfig.fileStorageBindings = Object.entries(ployConfig.fs).map(
			([bindingName, fsName]) => ({ bindingName, fsName: fsName }),
		);
		console.log(
			`Found file storage bindings in ploy.yaml: ${JSON.stringify(ctx.testConfig.fileStorageBindings)}`,
		);
	}

	if (ployConfig?.timer) {
		ctx.testConfig.timerBindings = Object.entries(ployConfig.timer).map(
			([bindingName, timerName]) => ({
				bindingName,
				timerName: timerName,
			}),
		);
		console.log(
			`Found timer bindings in ploy.yaml: ${JSON.stringify(ctx.testConfig.timerBindings)}`,
		);
	}

	if (ployConfig?.sandbox) {
		ctx.testConfig.sandboxBindings = Object.keys(ployConfig.sandbox).map(
			(bindingName) => ({ bindingName }),
		);
		console.log(
			`Found sandbox bindings in ploy.yaml: ${JSON.stringify(ctx.testConfig.sandboxBindings)}`,
		);
	}

	if (ployConfig?.service) {
		ctx.testConfig.serviceBindings = Object.keys(ployConfig.service).map(
			(bindingName) => ({ bindingName }),
		);
		console.log(
			`Found service bindings in ploy.yaml: ${JSON.stringify(ctx.testConfig.serviceBindings)}`,
		);
	}

	if (ployConfig?.auth) {
		ctx.testConfig.authBinding = {
			bindingName: ployConfig.auth.binding,
		};
		console.log(
			`Found auth binding in ploy.yaml: ${JSON.stringify(ctx.testConfig.authBinding)}`,
		);
	}

	if (ployConfig?.ai) {
		ctx.testConfig.ai = true;
		console.log("Found ai: true in ploy.yaml");
	}

	// Env vars are never declared in ploy.yaml. Seed the project settings the
	// deployed worker reads from the example's `.env` file, which is what backs
	// `env.vars.*` when the same example runs under `ploy dev`.
	const dotEnv = loadDotEnvSync(ctx.projectDir);
	if (Object.keys(dotEnv).length > 0) {
		ctx.testConfig.environmentVariables = Object.entries(dotEnv).map(
			([key, value]) => ({ key, value }),
		);
		console.log(
			`Found env vars in .env: ${JSON.stringify(Object.keys(dotEnv))}`,
		);
	}

	console.log("Starting internal service...");
	ctx.internalProcess = startService({
		filter: "internal",
		cwd: ctx.repoRoot,
		env: { NODE_ENV: "test", ...ctx.internalEnv },
		logPrefix: "[internal]",
	});

	console.log("Starting DB service...");
	ctx.dbProcess = startService({
		filter: "db",
		cwd: ctx.repoRoot,
		env: { NODE_ENV: "test", DB_STORAGE_DIR: "/tmp/ploy-db-storage" },
		logPrefix: "[db]",
	});

	console.log("Starting handler service...");
	ctx.handlerProcess = startService({
		filter: "handler",
		cwd: ctx.repoRoot,
		env: {
			NODE_ENV: "test",
			S3_BUCKET: "ploy",
			S3_ENDPOINT: "http://localhost:9000",
			S3_REGION: "us-east-1",
			S3_ACCESS_KEY_ID: "minioadmin",
			S3_SECRET_ACCESS_KEY: "minioadmin",
			// The sandbox service binds to loopback IPv4 only.
			SANDBOX_URL: "127.0.0.1:4006",
			...ctx.handlerEnv,
		},
		logPrefix: "[handler]",
	});

	// Start broker service if queue, workflow, state, file storage, or timer bindings are configured
	const hasQueueBindings =
		ctx.testConfig.queueBindings && ctx.testConfig.queueBindings.length > 0;
	const hasWorkflowBindings =
		ctx.testConfig.workflowBindings &&
		ctx.testConfig.workflowBindings.length > 0;
	const hasStateBindings =
		ctx.testConfig.stateBindings && ctx.testConfig.stateBindings.length > 0;
	const hasCacheBindings =
		ctx.testConfig.cacheBindings && ctx.testConfig.cacheBindings.length > 0;
	const hasFsBindings =
		ctx.testConfig.fileStorageBindings &&
		ctx.testConfig.fileStorageBindings.length > 0;
	const hasTimerBindings =
		ctx.testConfig.timerBindings && ctx.testConfig.timerBindings.length > 0;
	if (
		ctx.startBroker ||
		hasQueueBindings ||
		hasWorkflowBindings ||
		hasStateBindings ||
		hasCacheBindings ||
		hasFsBindings ||
		hasTimerBindings
	) {
		console.log("Starting broker service...");
		ctx.queueProcess = startService({
			filter: "broker",
			cwd: ctx.repoRoot,
			env: {
				NODE_ENV: "test",
				S3_BUCKET: "ploy",
				S3_ENDPOINT: "http://localhost:9000",
				S3_REGION: "us-east-1",
				S3_ACCESS_KEY_ID: "minioadmin",
				S3_SECRET_ACCESS_KEY: "minioadmin",
				...ctx.brokerEnv,
			},
			logPrefix: "[broker]",
		});
	}

	// The sandbox control plane runs whichever SANDBOX_PROVIDER the test
	// environment selects (docker by default, or a hosted provider like boat).
	if (ctx.testConfig.sandboxBindings?.length) {
		await killRemainingProcesses([4006]);
		console.log("Starting sandbox service...");
		ctx.sandboxProcess = startService({
			filter: "sandbox",
			cwd: ctx.repoRoot,
			env: {
				...boatEnv(),
				NODE_ENV: "test",
				PORT: "4006",
				HOST: "127.0.0.1",
				SANDBOX_SWEEP_INTERVAL_S: "0",
				// Backstop so a crashed run can't leave a Boat machine running long.
				BOAT_TTL_SECONDS: process.env.BOAT_TTL_SECONDS ?? "1800",
			},
			logPrefix: "[sandbox]",
		});
	}

	console.log("Waiting for internal service...");
	const internalReady = await waitForService("http://localhost:4003/");
	expect(internalReady).toBe(true);

	console.log("Waiting for DB service...");
	const dbReady = await waitForService("http://localhost:4004/");
	expect(dbReady).toBe(true);

	console.log("Waiting for handler service...");
	const handlerReady = await waitForService("http://localhost:8080/");
	expect(handlerReady).toBe(true);

	// Wait for broker service if started
	if (ctx.queueProcess) {
		console.log("Waiting for broker service...");
		const queueReady = await waitForService("http://localhost:4005/");
		expect(queueReady).toBe(true);
	}

	if (ctx.sandboxProcess) {
		console.log("Waiting for sandbox service...");
		const sandboxReady = await waitForService("http://localhost:4006/");
		expect(sandboxReady).toBe(true);
	}

	console.log("Services are ready!");

	setupS3Environment();
	await setupTestDatabase(ctx.testConfig);

	// Initialize auth schema in DB if auth binding is configured
	if (ctx.testConfig.authBinding?.databaseId) {
		await initializeAuthSchema(
			ctx.testConfig.authBinding.databaseId,
			"http://localhost:4004",
		);
	}
}

export async function teardownE2EServices(ctx: E2ETestContext): Promise<void> {
	if (ctx.handlerProcess) {
		console.log("Stopping handler service...");
		await stopService(ctx.handlerProcess);
	}

	if (ctx.queueProcess) {
		console.log("Stopping broker service...");
		await stopService(ctx.queueProcess);
	}

	if (ctx.sandboxProcess) {
		console.log("Stopping sandbox service...");
		await stopService(ctx.sandboxProcess);
		await killRemainingProcesses([4006]);
	}

	if (ctx.dbProcess) {
		console.log("Stopping DB service...");
		await stopService(ctx.dbProcess);
	}

	if (ctx.internalProcess) {
		console.log("Stopping internal service...");
		await stopService(ctx.internalProcess);
	}

	await killRemainingProcesses([4003, 4004, 4005]);
	await cleanupBuildArtifacts(ctx.distDir);
	await cleanupTestDatabase(ctx.testConfig);
}
