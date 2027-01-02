import { createServer } from "node:net";
import { relative } from "node:path";

import {
	EmulatorServer,
	applyWorkspaceMigrations,
	initializeDatabases,
	isLoopbackHostname,
	startMockServer,
	type DatabaseManager,
	type MockServer,
	type MockServerProject,
} from "@meetploy/emulator";
import {
	loadWorkspaceConfig,
	type DiscoveredProject,
} from "@meetploy/tools/cli";

import {
	ensureAgentRulesForProjects,
	getChangedAgentFiles,
} from "./generate-agent-files.js";
import { setupNextJsAi } from "./lib/next-ai.js";
import { spawnNextDev } from "./lib/next-dev.js";
import {
	ployHandlerRouteHint,
	waitForPloyHandler,
} from "./lib/ploy-handler.js";
import {
	isCloudflareViteProject,
	startCloudflareViteDev,
} from "./lib/vite-dev.js";

import type { ChildProcess } from "node:child_process";

interface WorkspaceDevOptions {
	workspaceRoot: string;
	host?: string;
	dashboardPort?: number;
	verbose?: boolean;
	watch?: boolean;
	/** Optional subset of project names to start. */
	only?: string[];
}

const DEFAULT_DASHBOARD_PORT = 9787;
const DEFAULT_WORKER_PORT_START = 8787;
const DEFAULT_HOST = "localhost";
/** Time to wait for a `next dev` / `vite` child to exit after SIGTERM before SIGKILL. */
const CHILD_SHUTDOWN_TIMEOUT_MS = 5000;

const RUNNABLE_KINDS = new Set(["worker", "dynamic", "nextjs", "static"]);

async function stopChild(
	name: string,
	child: ChildProcess,
	timeoutMs: number,
): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	const exited = new Promise<void>((resolve) => {
		child.once("exit", () => {
			resolve();
		});
	});
	try {
		child.kill("SIGTERM");
	} catch (err) {
		console.error(
			`[workspace] error sending SIGTERM to '${name}': ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => {
			resolve("timeout");
		}, timeoutMs);
	});
	const result = await Promise.race([exited.then(() => "exited"), timedOut]);
	if (timer) {
		clearTimeout(timer);
	}
	if (result === "timeout") {
		console.warn(
			`[workspace] '${name}' did not exit within ${String(timeoutMs)}ms; sending SIGKILL`,
		);
		try {
			child.kill("SIGKILL");
		} catch {
			// child may have exited between timeout and now
		}
		await exited;
	}
}

interface AllocatedProject {
	project: DiscoveredProject;
	port: number;
	host: string;
}

async function isPortAvailable(port: number, host: string): Promise<boolean> {
	return await new Promise((resolve) => {
		const server = createServer();
		server.once("error", () => {
			resolve(false);
		});
		server.once("listening", () => {
			server.close(() => {
				resolve(true);
			});
		});
		server.listen(port, host);
	});
}

async function findFreePort(start: number, host: string): Promise<number> {
	for (let candidate = start; candidate < start + 200; candidate++) {
		// eslint-disable-next-line no-await-in-loop
		if (await isPortAvailable(candidate, host)) {
			return candidate;
		}
	}
	throw new Error(`Could not find a free port near ${String(start)}`);
}

async function allocatePorts(
	projects: DiscoveredProject[],
	defaultHost: string,
	startPort: number,
): Promise<AllocatedProject[]> {
	const used = new Set<number>();
	const result: AllocatedProject[] = [];
	let cursor = startPort;

	for (const project of projects) {
		const explicit = project.config.dev?.port;
		const projectHost = project.config.dev?.host ?? defaultHost;
		let port: number;
		if (explicit !== undefined) {
			if (used.has(explicit)) {
				throw new Error(
					`Port ${String(explicit)} requested by project '${project.name}' is already used by another project in this workspace.`,
				);
			}
			port = explicit;
		} else {
			// eslint-disable-next-line no-await-in-loop
			let candidate = await findFreePort(cursor, projectHost);
			while (used.has(candidate)) {
				// eslint-disable-next-line no-await-in-loop
				candidate = await findFreePort(candidate + 1, projectHost);
			}
			port = candidate;
			cursor = port + 1;
		}
		used.add(port);
		result.push({ project, port, host: projectHost });
	}

	return result;
}

function logTable(dashboardUrl: string, allocations: AllocatedProject[]): void {
	console.log(`\nPloy workspace dev`);
	console.log(`  Dashboard: ${dashboardUrl}`);
	const namePad = Math.max(4, ...allocations.map((a) => a.project.name.length));
	const kindPad = Math.max(
		4,
		...allocations.map((a) => (a.project.config.kind ?? "worker").length),
	);
	for (const allocation of allocations) {
		const kind = allocation.project.config.kind ?? "worker";
		const url = `http://${allocation.host}:${String(allocation.port)}`;
		console.log(
			`  ${allocation.project.name.padEnd(namePad)}  ${kind.padEnd(kindPad)}  ${url}`,
		);
	}
	console.log("");
}

export async function startWorkspaceDev(
	options: WorkspaceDevOptions,
): Promise<void> {
	const host = options.host ?? DEFAULT_HOST;

	const { workspace, projects } = await loadWorkspaceConfig(
		options.workspaceRoot,
	);

	// Workspace yaml dashboard port < CLI flag, but the CLI flag still wins.
	const dashboardPort =
		options.dashboardPort ??
		workspace?.dashboard?.port ??
		DEFAULT_DASHBOARD_PORT;

	// A config that `extends` another one builds the app in another directory
	// (by default its parent's), so it can't run from its own directory and
	// would start a second copy of an app the workspace already runs.
	const variants = projects.filter(
		(p) => p.extends !== undefined && p.appDir !== p.dir,
	);
	for (const p of variants) {
		console.warn(
			`[workspace] Skipping project '${p.name}' (extends ${relative(options.workspaceRoot, p.extends ?? "")}). ` +
				`Run it on its own with: ploy dev -c ${relative(p.appDir, p.configPath)} (from ${relative(options.workspaceRoot, p.appDir) || "."})`,
		);
	}

	const filtered = projects.filter((p) => {
		const kind = p.config.kind ?? "worker";
		return RUNNABLE_KINDS.has(kind) && !variants.includes(p);
	});

	const skipped = projects.filter(
		(p) => !filtered.includes(p) && !variants.includes(p),
	);
	for (const p of skipped) {
		const kind = p.config.kind ?? "?";
		console.warn(
			`[workspace] Skipping project '${p.name}' (kind: ${kind}). Workspace mode runs worker, dynamic, nextjs, and static projects only.`,
		);
	}

	let runnable = filtered;
	if (options.only && options.only.length > 0) {
		const names = new Set(options.only);
		runnable = runnable.filter((p) => names.has(p.name));
		const missing = [...names].filter(
			(name) => !filtered.some((p) => p.name === name),
		);
		if (missing.length > 0) {
			throw new Error(
				`Unknown project(s): ${missing.join(", ")}. Available: ${filtered
					.map((p) => p.name)
					.join(", ")}`,
			);
		}
	}

	if (runnable.length === 0) {
		throw new Error(
			`No runnable Ploy projects found under ${options.workspaceRoot}.`,
		);
	}

	const agentFileResults = await ensureAgentRulesForProjects(
		runnable.map((project) => ({
			projectDir: project.dir,
			enabled: project.config.agentRules,
		})),
	);
	for (const [index, result] of agentFileResults.entries()) {
		if (!result) {
			continue;
		}
		const generated = getChangedAgentFiles(result);
		if (generated.length > 0) {
			console.log(
				`[workspace] Generated ${generated.join(" and ")} for AI agents in '${runnable[index].name}'. Set \`agentRules: false\` in its ploy.yaml to disable.`,
			);
		}
	}

	const dashboardPortFree = await isPortAvailable(dashboardPort, host);
	const effectiveDashboardPort = dashboardPortFree
		? dashboardPort
		: await findFreePort(dashboardPort, host);
	if (!dashboardPortFree) {
		console.warn(
			`[workspace] Port ${String(dashboardPort)} taken; using ${String(effectiveDashboardPort)} for the shared dashboard.`,
		);
	}

	const workerStart =
		workspace?.ports?.worker?.from ?? DEFAULT_WORKER_PORT_START;
	const allocations = await allocatePorts(runnable, host, workerStart);

	let dbManager: DatabaseManager | null = null;
	let mockServer: MockServer | null = null;
	const startedEmulators: EmulatorServer[] = [];
	interface StartedChild {
		name: string;
		child: ChildProcess;
		cleanup?: () => Promise<void>;
	}
	const startedChildren: StartedChild[] = [];
	// Forward reference — assigned once `shutdown` is defined below, but the
	// child error handlers are wired earlier and need to call it.
	const shutdownRef: { fn: (() => Promise<void>) | null } = { fn: null };

	const cleanup = async (): Promise<void> => {
		// Send SIGTERM and wait for each child to exit, with a SIGKILL
		// fallback so we never leave orphan processes when the parent exits.
		await Promise.all(
			startedChildren.map(({ name, child }) =>
				stopChild(name, child, CHILD_SHUTDOWN_TIMEOUT_MS),
			),
		);
		// After processes are gone, run their per-child cleanup (e.g. delete
		// the synthesized wrangler.json and miniflare registry dir for Vite).
		await Promise.all(
			startedChildren.map(async ({ name, cleanup: childCleanup }) => {
				if (!childCleanup) {
					return;
				}
				try {
					await childCleanup();
				} catch (err) {
					console.error(
						`[workspace] error cleaning up '${name}': ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}),
		);
		startedChildren.length = 0;
		for (const emulator of startedEmulators) {
			try {
				await emulator.stop();
			} catch (err) {
				console.error(
					`[workspace] error stopping emulator: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		startedEmulators.length = 0;
		if (mockServer) {
			try {
				await mockServer.close();
			} catch (err) {
				console.error(
					`[workspace] error stopping mock server: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			mockServer = null;
		}
		if (dbManager) {
			try {
				dbManager.close();
			} catch (err) {
				console.error(
					`[workspace] error closing databases: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			dbManager = null;
		}
	};

	try {
		dbManager = initializeDatabases(
			options.workspaceRoot,
			options.workspaceRoot,
		);

		// Static sites only serve files. They have no local bindings or dispatch URL.
		const runtimes = allocations.filter(
			({ project }) => project.config.kind !== "static",
		);
		applyWorkspaceMigrations(
			runtimes.map(({ project }) => project),
			dbManager,
		);

		const mockProjects: MockServerProject[] = runtimes.map((allocation) => {
			const kind = allocation.project.config.kind ?? "worker";
			const isViteProject =
				kind === "dynamic" && isCloudflareViteProject(allocation.project.dir);
			const baseUrl = `http://${allocation.host}:${String(allocation.port)}`;
			// Next.js and Cloudflare-Vite apps don't expose Ploy handler routes
			// (queue/timer/workflow) over their dev-server port — they consume
			// bindings via the dashboard but cannot be dispatched to. A Next.js
			// app is the exception for cron: its /ploy-handler route dispatches
			// triggers to the project's `scheduled` handler.
			const workerUrl =
				kind === "nextjs" || isViteProject ? undefined : baseUrl;
			const cronWorkerUrl =
				kind === "nextjs" ? `${baseUrl}/ploy-handler` : undefined;
			return {
				name: allocation.project.name,
				dir: allocation.project.dir,
				config: allocation.project.config,
				workerUrl,
				cronWorkerUrl,
			};
		});

		// Pass the first worker-style project's URL as the default dispatch target
		// so workflow handlers triggered from the dashboard route somewhere
		// useful (each project's queue/cron/timer processor still routes
		// queue/cron/timer events to its own worker).
		const defaultWorkerUrl = mockProjects.find((p) => p.workerUrl)?.workerUrl;
		if (
			!defaultWorkerUrl &&
			mockProjects.some(
				(p) =>
					p.config.workflow ??
					p.config.timer ??
					(p.config.cron && !p.cronWorkerUrl),
			)
		) {
			console.warn(
				"[workspace] No worker/dynamic project in this workspace; dashboard-triggered workflows, crons, and timers will have no dispatch target.",
			);
		}
		mockServer = await startMockServer(
			dbManager,
			{},
			{
				port: effectiveDashboardPort,
				allowRemote: !isLoopbackHostname(host),
				workerUrl: defaultWorkerUrl,
				workspace: mockProjects,
				dashboardEnabled: true,
				dataDir: `${options.workspaceRoot}/.ploy`,
			},
		);

		const dashboardUrl = `http://${host}:${String(mockServer.port)}`;
		const sharedMockServerUrl = dashboardUrl;

		logTable(dashboardUrl, allocations);

		for (const allocation of allocations) {
			const kind = allocation.project.config.kind ?? "worker";
			const projectName = allocation.project.name;

			if (kind === "nextjs") {
				// eslint-disable-next-line no-await-in-loop
				const aiEnv = await setupNextJsAi({
					projectDir: allocation.project.dir,
				});
				// The dev AI binding is org-scoped, so forwarding it to the shared
				// mock server gives sandboxes the same AI env a worker project would.
				if (aiEnv.PLOY_AI_URL && mockServer) {
					mockServer.setSandboxAi({
						url: aiEnv.PLOY_AI_URL,
						token: aiEnv.PLOY_AI_TOKEN,
					});
				}
				const child = spawnNextDev({
					projectDir: allocation.project.dir,
					port: allocation.port,
					host: allocation.host,
					dashboardUrl: sharedMockServerUrl,
					env: aiEnv,
					logPrefix: `[${projectName}]`,
				});
				child.on("error", (err) => {
					console.error(
						`[workspace] failed to spawn next dev for '${projectName}': ${err.message}`,
					);
					process.exitCode = 1;
					void shutdownRef.fn?.();
				});
				child.on("exit", (code) => {
					if (code !== 0 && code !== null) {
						console.error(
							`[workspace] next dev for '${projectName}' exited with code ${String(code)}`,
						);
					}
				});
				startedChildren.push({ name: projectName, child });
				continue;
			}

			if (
				kind === "dynamic" &&
				isCloudflareViteProject(allocation.project.dir)
			) {
				// eslint-disable-next-line no-await-in-loop
				const { child, cleanup: viteCleanup } = await startCloudflareViteDev({
					projectDir: allocation.project.dir,
					port: allocation.port,
					host: allocation.host,
					dashboardUrl: sharedMockServerUrl,
					logPrefix: `[${projectName}]`,
				});
				child.on("error", (err) => {
					console.error(
						`[workspace] failed to spawn vite for '${projectName}': ${err.message}`,
					);
					process.exitCode = 1;
					void shutdownRef.fn?.();
				});
				child.on("exit", (code) => {
					if (code !== 0 && code !== null) {
						console.error(
							`[workspace] vite for '${projectName}' exited with code ${String(code)}`,
						);
					}
				});
				startedChildren.push({
					name: projectName,
					child,
					cleanup: viteCleanup,
				});
				continue;
			}

			const emulator = new EmulatorServer({
				port: allocation.port,
				host: allocation.host,
				projectDir: allocation.project.dir,
				workspaceRoot: options.workspaceRoot,
				sharedMockServerUrl,
				projectName: allocation.project.name,
				watch: options.watch ?? true,
				verbose: options.verbose ?? false,
				configPath: "ploy.yaml",
			});
			// eslint-disable-next-line no-await-in-loop
			await emulator.start();
			startedEmulators.push(emulator);

			// The shared mock server was started before this emulator resolved its
			// dev AI binding, so forward the creds in now. Sandboxes launched by any
			// worker then get the AI gateway env (OPENAI_API_KEY etc.) injected, the
			// same as standalone `ploy dev`. The dev AI binding is org-scoped, so when
			// several projects resolve creds the last one wins — any is valid.
			const aiBinding = emulator.getResolvedAiBinding();
			if (aiBinding.url && mockServer) {
				mockServer.setSandboxAi(aiBinding);
			}
		}

		// Cron triggers for Next.js projects are delivered over HTTP, so hold
		// the first tick until those dev servers answer. Workerd projects run
		// their own scheduler and are unaffected.
		const cronTargets = mockProjects.filter(
			(p) => p.cronWorkerUrl && p.config.cron,
		);
		const startedMockServer = mockServer;
		if (cronTargets.length > 0 && startedMockServer) {
			void Promise.all(
				cronTargets.map(async (p) => {
					const status = await waitForPloyHandler(p.cronWorkerUrl ?? "");
					if (status === "missing") {
						console.warn(`[workspace] '${p.name}': ${ployHandlerRouteHint()}`);
					} else if (status === "unreachable") {
						console.warn(
							`[workspace] '${p.name}' did not become reachable; its cron triggers are not running`,
						);
					}
					return { name: p.name, status };
				}),
			).then((results) => {
				const ready = results
					.filter((r) => r.status === "ready")
					.map((r) => r.name);
				if (ready.length > 0) {
					startedMockServer.startCrons(ready);
				}
			});
		}
	} catch (err) {
		await cleanup();
		throw err;
	}

	let stopping = false;
	const shutdown = async () => {
		if (stopping) {
			return;
		}
		stopping = true;
		console.log("\n[workspace] Shutting down...");
		await cleanup();
		process.exit(process.exitCode ?? 0);
	};
	shutdownRef.fn = shutdown;

	process.on("SIGINT", () => {
		void shutdown();
	});
	process.on("SIGTERM", () => {
		void shutdown();
	});
}
