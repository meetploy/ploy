import { createServer } from "node:net";

import {
	EmulatorServer,
	applyWorkspaceMigrations,
	initializeDatabases,
	startMockServer,
	type MockServer,
	type MockServerProject,
} from "@meetploy/emulator";
import {
	loadWorkspaceConfig,
	type DiscoveredProject,
} from "@meetploy/tools/cli";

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

const RUNNABLE_KINDS = new Set(["worker", "dynamic"]);

interface AllocatedProject {
	project: DiscoveredProject;
	port: number;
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
	host: string,
	startPort: number,
): Promise<AllocatedProject[]> {
	const used = new Set<number>();
	const result: AllocatedProject[] = [];
	let cursor = startPort;

	for (const project of projects) {
		const explicit = project.config.dev?.port;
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
			let candidate = await findFreePort(cursor, host);
			while (used.has(candidate)) {
				candidate = await findFreePort(candidate + 1, host);
			}
			port = candidate;
			cursor = port + 1;
		}
		used.add(port);
		result.push({ project, port });
	}

	return result;
}

function logTable(
	dashboardUrl: string,
	allocations: AllocatedProject[],
	host: string,
): void {
	console.log(`\nPloy workspace dev`);
	console.log(`  Dashboard: ${dashboardUrl}`);
	const namePad = Math.max(4, ...allocations.map((a) => a.project.name.length));
	const kindPad = Math.max(
		4,
		...allocations.map((a) => (a.project.config.kind ?? "worker").length),
	);
	for (const { project, port } of allocations) {
		const kind = project.config.kind ?? "worker";
		const url = `http://${host}:${String(port)}`;
		console.log(
			`  ${project.name.padEnd(namePad)}  ${kind.padEnd(kindPad)}  ${url}`,
		);
	}
	console.log("");
}

export async function startWorkspaceDev(
	options: WorkspaceDevOptions,
): Promise<void> {
	const host = options.host ?? DEFAULT_HOST;
	const dashboardPort =
		options.dashboardPort ?? options.dashboardPort ?? DEFAULT_DASHBOARD_PORT;

	const { workspace, projects } = await loadWorkspaceConfig(
		options.workspaceRoot,
	);

	const filtered = projects.filter((p) => {
		const kind = p.config.kind ?? "worker";
		return RUNNABLE_KINDS.has(kind);
	});

	const skipped = projects.filter((p) => !filtered.includes(p));
	for (const p of skipped) {
		const kind = p.config.kind ?? "?";
		console.warn(
			`[workspace] Skipping project '${p.name}' (kind: ${kind}). Workspace mode currently runs worker/dynamic projects only.`,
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

	const dbManager = initializeDatabases(
		options.workspaceRoot,
		options.workspaceRoot,
	);

	applyWorkspaceMigrations(
		runnable.map((p) => ({
			name: p.name,
			dir: p.dir,
			config: p.config,
		})),
		dbManager,
	);

	const mockProjects: MockServerProject[] = allocations.map(
		({ project, port }) => ({
			name: project.name,
			dir: project.dir,
			config: project.config,
			workerUrl: `http://${host}:${String(port)}`,
		}),
	);

	const mockServer: MockServer = await startMockServer(
		dbManager,
		{},
		{
			port: effectiveDashboardPort,
			workspace: mockProjects,
			dashboardEnabled: true,
			dataDir: `${options.workspaceRoot}/.ploy`,
		},
	);

	const dashboardUrl = `http://${host}:${String(mockServer.port)}`;
	const sharedMockServerUrl = dashboardUrl;

	logTable(dashboardUrl, allocations, host);

	const emulators: EmulatorServer[] = [];

	for (const { project, port } of allocations) {
		const emulator = new EmulatorServer({
			port,
			host,
			projectDir: project.dir,
			workspaceRoot: options.workspaceRoot,
			sharedMockServerUrl,
			projectName: project.name,
			watch: options.watch ?? true,
			verbose: options.verbose ?? false,
			configPath: "ploy.yaml",
		});
		// eslint-disable-next-line no-await-in-loop
		await emulator.start();
		emulators.push(emulator);
	}

	let stopping = false;
	const shutdown = async () => {
		if (stopping) {
			return;
		}
		stopping = true;
		console.log("\n[workspace] Shutting down...");
		for (const emulator of emulators) {
			try {
				await emulator.stop();
			} catch (err) {
				console.error(
					`[workspace] error stopping emulator: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		try {
			await mockServer.close();
			dbManager.close();
		} catch (err) {
			console.error(
				`[workspace] error stopping shared services: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		process.exit(0);
	};

	process.on("SIGINT", () => {
		void shutdown();
	});
	process.on("SIGTERM", () => {
		void shutdown();
	});
}
