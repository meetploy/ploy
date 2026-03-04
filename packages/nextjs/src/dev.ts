/**
 * Development mode support for Ploy Next.js integration.
 *
 * Delegates to the emulator for mock server startup, binding creation,
 * queue processing, and workflow dispatch — no business logic reimplementation.
 */

import { registerHandlers } from "./handler.js";

import type { PloyDevConfig } from "./types.js";

// Paths to search for ploy.ts handlers
const PLOY_HANDLERS_PATHS = [
	"ploy.ts",
	"ploy.js",
	"src/ploy.ts",
	"src/ploy.js",
	"app/ploy.ts",
	"app/ploy.js",
];

/**
 * Find and import the user's ploy.ts handlers file.
 */
interface WorkflowEntryDev {
	handler: (context: {
		input: unknown;
		step: unknown;
		env: unknown;
	}) => Promise<unknown>;
	onError?: (
		error: Error,
		context: { input: unknown; step: unknown; env: unknown },
	) => Promise<void>;
}

async function findAndImportHandlers(): Promise<{
	message?: (event: unknown, env: unknown, ctx: unknown) => Promise<void>;
	workflows?: Record<string, WorkflowEntryDev>;
} | null> {
	try {
		const fs = await import("node:fs/promises");
		const path = await import("node:path");

		const cwd = process.cwd();

		for (const handlerPath of PLOY_HANDLERS_PATHS) {
			const fullPath = path.resolve(cwd, handlerPath);
			try {
				await fs.access(fullPath);
				const fileUrl = `file://${fullPath}`;
				const module = (await import(fileUrl)) as Record<string, unknown>;
				const handlers = (module.default ?? module) as {
					message?: (
						event: unknown,
						env: unknown,
						ctx: unknown,
					) => Promise<void>;
					workflows?: Record<string, WorkflowEntryDev>;
				};

				if (handlers.message ?? handlers.workflows) {
					// eslint-disable-next-line no-console
					console.log(`[Ploy] Loaded handlers from ${handlerPath}`);
					return handlers;
				}
			} catch {
				// File doesn't exist or import failed, continue searching
			}
		}

		return null;
	} catch {
		return null;
	}
}

/**
 * Initialize Ploy context for local development with next dev.
 *
 * Uses the emulator's mock server for all binding proxying, queue processing,
 * and workflow dispatch. This function is a thin wrapper that:
 * 1. Delegates to the emulator for context setup (DB, queue, workflow, auth bindings)
 * 2. Discovers and registers the user's ploy.ts handlers for the route handler
 * 3. When running standalone (not under `ploy dev`), starts the emulator's
 *    dev dashboard which provides the mock server with queue/workflow processing
 *
 * @example
 * ```typescript
 * // next.config.ts
 * import type { NextConfig } from "next";
 *
 * if (process.env.NODE_ENV === "development") {
 *   const { initPloyForDev } = await import("@meetploy/nextjs");
 *   await initPloyForDev();
 * }
 *
 * const nextConfig: NextConfig = {
 *   // your config...
 * };
 *
 * export default nextConfig;
 * ```
 */
export async function initPloyForDev(config?: PloyDevConfig): Promise<void> {
	// Only run in development
	if (process.env.NODE_ENV !== "development") {
		return;
	}

	// Check if already initialized
	if ((globalThis as Record<string, unknown>).__PLOY_DEV_INITIALIZED__) {
		return;
	}

	const port = process.env.PORT ?? "3000";
	const handlerUrl =
		config?.queueHandlerUrl ?? `http://localhost:${port}/ploy-handler`;

	// Determine if running under `ploy dev` (CLI already started mock server)
	const cliMockServerUrl = process.env.PLOY_MOCK_SERVER_URL;

	if (cliMockServerUrl) {
		// Under `ploy dev`: emulator's initPloyForDev handles context setup.
		// Use subpath import to avoid pulling in esbuild via Turbopack.
		const { initPloyForDev: emulatorInit } = await import(
			"@meetploy/emulator/nextjs-dev"
		);
		await emulatorInit({
			configPath: config?.configPath,
			bindings: config?.bindings,
		});
	} else {
		// Standalone mode: start the emulator's dev dashboard with workerUrl
		// so it dispatches workflow executions and queue messages to our handler.
		// Use subpath import to avoid pulling in esbuild via Turbopack.
		const { startDevDashboard } = await import(
			"@meetploy/emulator/dev-dashboard"
		);

		const dashboard = await startDevDashboard({
			configPath: config?.configPath
				? config.configPath.replace(/^\.\//, "")
				: undefined,
			workerUrl: handlerUrl,
		});

		const dashboardUrl = `http://localhost:${String(dashboard.port)}`;

		// Set PLOY_MOCK_SERVER_URL so the emulator's initPloyForDev uses the
		// dashboard's mock server instead of starting a second one.
		process.env.PLOY_MOCK_SERVER_URL = dashboardUrl;

		// Now delegate to the emulator's initPloyForDev to build the context
		// with binding proxies pointing to the dashboard.
		const { initPloyForDev: emulatorInit } = await import(
			"@meetploy/emulator/nextjs-dev"
		);
		await emulatorInit({
			configPath: config?.configPath,
			bindings: config?.bindings,
		});

		// Set up cleanup on process exit
		const cleanup = async () => {
			await dashboard.close();
		};

		process.on("SIGINT", () => {
			void cleanup().then(() => {
				process.exit(0);
			});
		});
		process.on("SIGTERM", () => {
			void cleanup().then(() => {
				process.exit(0);
			});
		});
	}

	// Auto-import ploy.ts and register handlers for the route handler
	const handlers = await findAndImportHandlers();
	if (handlers) {
		registerHandlers(handlers);

		if (handlers.workflows) {
			// eslint-disable-next-line no-console
			console.log(
				`[Ploy] Workflow executions will be dispatched to ${handlerUrl}`,
			);
		}
	} else {
		// eslint-disable-next-line no-console
		console.log(
			"[Ploy] No ploy.ts handlers found (queue/workflow processing disabled).",
		);
	}
}
