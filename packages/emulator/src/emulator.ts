import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { bundleWorker } from "./bundler/bundler.js";
import { createFileWatcher, type FileWatcher } from "./bundler/watcher.js";
import { loadEnvVars } from "./config/env.js";
import {
	getWorkerEntryPoint,
	type PloyConfig,
	readEmulatorProject,
} from "./config/ploy-config.js";
import { writeWorkerdConfig } from "./config/workerd-config.js";
import { resolveDevAiBindings } from "./dev-ai.js";
import {
	createCronScheduler,
	type CronScheduler,
} from "./services/cron-service.js";
import { isLoopbackHostname } from "./services/local-only.js";
import { startMockServer, type MockServer } from "./services/mock-server.js";
import {
	createQueueProcessor,
	type QueueProcessor,
} from "./services/queue-service.js";
import { startStaticServer } from "./services/static-server.js";
import {
	createTimerProcessor,
	type TimerProcessor,
} from "./services/timer-service.js";
import * as logger from "./utils/logger.js";
import { ensureTempDir, ensureDataDir } from "./utils/paths.js";
import {
	applyProjectDbMigrations,
	initializeDatabases,
	type DatabaseManager,
} from "./utils/sqlite.js";

import type { StaticServer } from "./services/static-server.js";

export interface EmulatorOptions {
	port?: number;
	host?: string;
	configPath?: string;
	watch?: boolean;
	verbose?: boolean;
	dashboardPort?: number;
	/**
	 * Working directory for the project (defaults to process.cwd()). Useful
	 * when the orchestrator launches multiple emulators from a workspace
	 * root and each project lives in a subdirectory.
	 */
	projectDir?: string;
	/**
	 * If set, resource files (DBs, fs entries, emulator state) live under
	 * `<workspaceRoot>/.ploy/` and are shared across all projects in the
	 * workspace.
	 */
	workspaceRoot?: string;
	/**
	 * If set, this emulator skips starting its own mock server and dashboard,
	 * using the supplied URL for workerd's mock-service binding instead.
	 * The orchestrator is responsible for starting the shared server and
	 * applying migrations.
	 */
	sharedMockServerUrl?: string;
	/**
	 * The display name used in log prefixes when running under the workspace
	 * orchestrator. Defaults to the basename of `projectDir`.
	 */
	projectName?: string;
}

export class EmulatorServer {
	private options: {
		port: number;
		host: string;
		configPath: string;
		watch: boolean;
		verbose: boolean;
		dashboardPort: number;
		workspaceRoot?: string;
		sharedMockServerUrl?: string;
		projectName?: string;
	};
	private projectDir: string;
	private tempDir = "";
	private config: PloyConfig | null = null;
	private dbManager: DatabaseManager | null = null;
	private mockServer: MockServer | null = null;
	private staticServer: StaticServer | null = null;
	private workerdProcess: ChildProcess | null = null;
	private fileWatcher: FileWatcher | null = null;
	private queueProcessor: QueueProcessor | null = null;
	private cronScheduler: CronScheduler | null = null;
	private timerProcessor: TimerProcessor | null = null;
	private resolvedEnvVars: Record<string, string> = {};

	public constructor(options: EmulatorOptions = {}) {
		// Default dashboard port is emulator port + 1000 (e.g., 9787 for 8787)
		const port = options.port ?? 8787;
		this.options = {
			port,
			host: options.host ?? "localhost",
			configPath: options.configPath ?? "ploy.yaml",
			watch: options.watch ?? true,
			verbose: options.verbose ?? false,
			dashboardPort: options.dashboardPort ?? port + 1000,
			workspaceRoot: options.workspaceRoot,
			sharedMockServerUrl: options.sharedMockServerUrl,
			projectName: options.projectName,
		};
		this.projectDir = options.projectDir ?? process.cwd();
	}

	/**
	 * The dev AI binding creds resolved for this project. Exposed so the
	 * workspace orchestrator can forward them into the shared mock server's
	 * sandbox manager, which it starts before this emulator resolves them.
	 */
	public getResolvedAiBinding(): { url?: string; token?: string } {
		return {
			url: this.resolvedEnvVars.PLOY_AI_URL,
			token: this.resolvedEnvVars.PLOY_AI_TOKEN,
		};
	}

	public async start(): Promise<void> {
		logger.log("Starting Ploy emulator...");

		try {
			const { config, appDir } = readEmulatorProject(
				this.projectDir,
				this.options.configPath,
			);
			this.config = config;
			if (config.kind === "static") {
				this.staticServer = await startStaticServer(
					appDir,
					config,
					this.options,
				);
				if (!this.options.sharedMockServerUrl) {
					this.setupSignalHandlers();
				}
				return;
			}

			logger.debug(
				`Loaded config: ${JSON.stringify(this.config)}`,
				this.options.verbose,
			);

			// Load env vars from the project's .env file
			this.resolvedEnvVars = loadEnvVars(this.projectDir);
			const devAiEnvVars = await resolveDevAiBindings(
				this.projectDir,
				this.config,
			);
			this.resolvedEnvVars = {
				...this.resolvedEnvVars,
				...devAiEnvVars,
			};
			if (Object.keys(this.resolvedEnvVars).length > 0) {
				logger.debug(
					`Resolved env vars: ${Object.keys(this.resolvedEnvVars).join(", ")}`,
					this.options.verbose,
				);
			}

			this.tempDir = ensureTempDir(this.projectDir);
			ensureDataDir(this.projectDir, this.options.workspaceRoot);
			logger.debug(`Temp dir: ${this.tempDir}`, this.options.verbose);

			let mockServiceUrl: string;

			if (this.options.sharedMockServerUrl) {
				// Workspace orchestrator owns the mock server, dashboard, and
				// migrations. Just open a connection to the shared databases for
				// any local lookups (queue/cron/timer processors below need
				// emulatorDb access).
				this.dbManager = initializeDatabases(
					this.projectDir,
					this.options.workspaceRoot,
				);
				logger.debug(
					"Connected to shared workspace databases",
					this.options.verbose,
				);
				mockServiceUrl = this.options.sharedMockServerUrl;
			} else {
				this.dbManager = initializeDatabases(
					this.projectDir,
					this.options.workspaceRoot,
				);
				applyProjectDbMigrations(
					this.projectDir,
					this.config,
					this.dbManager,
					dirname(resolve(this.projectDir, this.options.configPath)),
				);
				logger.debug("Initialized databases", this.options.verbose);

				const workerUrl = `http://${this.options.host}:${String(this.options.port)}`;
				const dashboardPort = this.options.dashboardPort;
				this.mockServer = await startMockServer(this.dbManager, this.config, {
					workerUrl,
					port: dashboardPort,
					allowRemote: !isLoopbackHostname(this.options.host),
					dashboardEnabled: true,
					sandboxAi: {
						url: this.resolvedEnvVars.PLOY_AI_URL,
						token: this.resolvedEnvVars.PLOY_AI_TOKEN,
					},
				});
				logger.debug(
					`Mock server started on port ${String(this.mockServer.port)}`,
					this.options.verbose,
				);

				mockServiceUrl = `http://localhost:${String(this.mockServer.port)}`;
			}

			const entryPoint = getWorkerEntryPoint(this.projectDir, this.config);
			logger.debug(`Entry point: ${entryPoint}`, this.options.verbose);

			await this.bundle(entryPoint, mockServiceUrl);

			const mockServicePort =
				this.mockServer?.port ??
				(() => {
					const parsed = new URL(mockServiceUrl);
					return Number.parseInt(parsed.port, 10);
				})();

			const workerdConfigPath = writeWorkerdConfig({
				tempDir: this.tempDir,
				bundlePath: join(this.tempDir, "worker.bundle.js"),
				port: this.options.port,
				mockServicePort,
				config: this.config,
			});

			await this.startWorkerd(workerdConfigPath);

			if (this.options.watch) {
				const srcDir = this.getSrcDir();
				this.fileWatcher = createFileWatcher(srcDir, async () => {
					logger.log("Changes detected, rebuilding...");
					try {
						await this.bundle(entryPoint, mockServiceUrl);
						logger.success("Rebuild complete");
					} catch (err) {
						logger.error(
							`Rebuild failed: ${err instanceof Error ? err.message : String(err)}`,
						);
					}
				});
				this.fileWatcher.start();
				logger.debug(`Watching ${srcDir} for changes`, this.options.verbose);
			}

			if (this.config.queue) {
				const workerUrl = `http://${this.options.host}:${String(this.options.port)}`;
				this.queueProcessor = createQueueProcessor(
					this.dbManager.emulatorDb,
					this.config.queue,
					workerUrl,
				);
				this.queueProcessor.start();
				logger.debug("Queue processor started", this.options.verbose);
			}

			if (this.config.cron) {
				const workerUrl = `http://${this.options.host}:${String(this.options.port)}`;
				this.cronScheduler = createCronScheduler(
					this.dbManager.emulatorDb,
					this.config.cron,
					workerUrl,
				);
				this.cronScheduler.start();
				logger.debug("Cron scheduler started", this.options.verbose);
			}

			if (this.config.timer) {
				const workerUrl = `http://${this.options.host}:${String(this.options.port)}`;
				this.timerProcessor = createTimerProcessor(
					this.dbManager.emulatorDb,
					workerUrl,
				);
				this.timerProcessor.start();
				logger.debug("Timer processor started", this.options.verbose);
			}

			logger.success(
				`Emulator running at http://${this.options.host}:${String(this.options.port)}`,
			);
			if (this.mockServer) {
				logger.log(
					`  Dashboard: http://${this.options.host}:${String(this.mockServer.port)}`,
				);
			}

			if (Object.keys(this.resolvedEnvVars).length > 0) {
				logger.log(
					`  Env vars: ${Object.keys(this.resolvedEnvVars).join(", ")}`,
				);
			}
			if (this.config.db) {
				logger.log(`  DB bindings: ${Object.keys(this.config.db).join(", ")}`);
			}
			if (this.config.queue) {
				logger.log(
					`  Queue bindings: ${Object.keys(this.config.queue).join(", ")}`,
				);
			}
			if (this.config.fs) {
				logger.log(
					`  File Storage bindings: ${Object.keys(this.config.fs).join(", ")}`,
				);
			}
			if (this.config.workflow) {
				logger.log(
					`  Workflow bindings: ${Object.keys(this.config.workflow).join(", ")}`,
				);
			}
			if (this.config.cron) {
				for (const [name, expr] of Object.entries(this.config.cron)) {
					logger.log(`  Cron: ${name} = ${expr}`);
				}
			}
			if (this.config.timer) {
				logger.log(
					`  Timer bindings: ${Object.keys(this.config.timer).join(", ")}`,
				);
			}
			if (this.config.ai) {
				logger.log(`  AI binding: ${this.resolvedEnvVars.PLOY_AI_URL}`);
			}

			if (!this.options.sharedMockServerUrl) {
				this.setupSignalHandlers();
			}
		} catch (err) {
			logger.error(
				`Failed to start emulator: ${err instanceof Error ? err.message : String(err)}`,
			);
			await this.stop();
			throw err;
		}
	}

	private async bundle(
		entryPoint: string,
		mockServiceUrl: string,
	): Promise<void> {
		if (!this.config) {
			throw new Error("Config not loaded");
		}

		await bundleWorker({
			projectDir: this.projectDir,
			tempDir: this.tempDir,
			entryPoint,
			config: this.config,
			mockServiceUrl,
			envVars: this.resolvedEnvVars,
		});
	}

	private async startWorkerd(configPath: string): Promise<void> {
		const args = ["serve", "--experimental", "--verbose", configPath];

		if (this.options.watch) {
			args.push("--watch");
		}

		// Run workerd using the shell wrapper script from node_modules/.bin
		// which properly sets up the environment. This avoids the exit code 254
		// issue that occurs when spawning the binary directly on Linux.
		const workerdBin = this.findWorkerdBinary();

		// Always log the workerd binary path for debugging
		logger.log(`[ploy] Using workerd binary: ${workerdBin}`);
		logger.debug(
			`Starting workerd: ${workerdBin} ${args.join(" ")}`,
			this.options.verbose,
		);

		await new Promise((resolve, reject) => {
			// Get the directory of the workerd binary for PATH
			const workerdBinDir = dirname(workerdBin);

			// Use shell: true to ensure the wrapper script runs correctly
			// Also ensure the workerd binary directory is in PATH
			this.workerdProcess = spawn(workerdBin, args, {
				cwd: this.tempDir,
				stdio: ["pipe", "pipe", "pipe"],
				shell: true,
				env: {
					...process.env,
					PATH: `${workerdBinDir}:${process.env.PATH ?? ""}`,
				},
			});

			let started = false;
			let stderrOutput = "";

			this.workerdProcess.stdout?.on("data", (data: Buffer) => {
				const output = data.toString();
				// Always forward stdout (includes worker console.log output)
				logger.log(`[workerd stdout] ${output.trim()}`);

				if (
					!started &&
					(output.includes("Listening") || output.includes("running"))
				) {
					started = true;
					resolve(undefined);
				}
			});

			this.workerdProcess.stderr?.on("data", (data: Buffer) => {
				const output = data.toString();
				stderrOutput += output;
				// Always log stderr output for debugging workerd issues
				logger.log(`[workerd stderr] ${output.trim()}`);
				if (output.includes("error") || output.includes("Error")) {
					logger.error(output.trim());
				} else if (this.options.verbose) {
					process.stderr.write(output);
				}

				if (!started && output.includes("Listening")) {
					started = true;
					resolve(undefined);
				}
			});

			this.workerdProcess.on("error", (err) => {
				logger.error(`workerd error: ${err.message}`);
				if (!started) {
					reject(err);
				}
			});

			this.workerdProcess.on("exit", (code) => {
				if (code !== 0 && code !== null) {
					logger.error(`workerd exited with code ${String(code)}`);
					if (stderrOutput) {
						logger.error(`workerd stderr: ${stderrOutput.trim()}`);
					}
				}
				if (!started) {
					reject(new Error(`workerd exited with code ${String(code)}`));
				}
			});

			setTimeout(() => {
				if (!started) {
					started = true;
					resolve(undefined);
				}
			}, 2000);
		});
	}

	private findWorkerdBinary(): string {
		// Get the directory where this module is located
		const __filename = fileURLToPath(import.meta.url);
		const __dirname = dirname(__filename);
		const emulatorPkgDir = join(__dirname, "..");

		// Use the .bin wrapper script which properly sets up the environment
		const possiblePaths = [
			// Look in emulator package's node_modules first
			join(emulatorPkgDir, "node_modules", ".bin", "workerd"),
			// Then look in project's node_modules
			join(this.projectDir, "node_modules", ".bin", "workerd"),
			// Finally fall back to PATH
			"workerd",
		];

		for (const p of possiblePaths) {
			if (p === "workerd" || existsSync(p)) {
				return p;
			}
		}

		return "workerd";
	}

	private getSrcDir(): string {
		const possibleDirs = [join(this.projectDir, "src"), this.projectDir];

		for (const dir of possibleDirs) {
			if (existsSync(dir)) {
				return dir;
			}
		}

		return this.projectDir;
	}

	private setupSignalHandlers(): void {
		const handler = () => {
			logger.log("\nShutting down...");
			void this.stop().then(() => {
				process.exit(0);
			});
		};

		process.on("SIGINT", handler);
		process.on("SIGTERM", handler);
	}

	public async stop(): Promise<void> {
		if (this.staticServer) {
			await this.staticServer.close();
			this.staticServer = null;
		}

		if (this.cronScheduler) {
			this.cronScheduler.stop();
			this.cronScheduler = null;
		}

		if (this.timerProcessor) {
			this.timerProcessor.stop();
			this.timerProcessor = null;
		}

		if (this.queueProcessor) {
			this.queueProcessor.stop();
			this.queueProcessor = null;
		}

		if (this.fileWatcher) {
			this.fileWatcher.stop();
			this.fileWatcher = null;
		}

		if (this.workerdProcess) {
			this.workerdProcess.kill("SIGTERM");
			this.workerdProcess = null;
		}

		if (this.mockServer) {
			await this.mockServer.close();
			this.mockServer = null;
		}

		if (this.dbManager) {
			this.dbManager.close();
			this.dbManager = null;
		}

		logger.log("Emulator stopped");
	}
}

export async function startEmulator(
	options: EmulatorOptions = {},
): Promise<EmulatorServer> {
	const emulator = new EmulatorServer(options);
	await emulator.start();
	return emulator;
}
