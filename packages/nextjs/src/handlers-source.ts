/**
 * Discovery of the user's Ploy handlers module.
 *
 * The same list the builder bundles as `handlers.js` in production, so a
 * handlers file that receives queue, workflow, or cron deliveries after
 * deploying receives them under `next dev` too.
 */

/** Paths searched for the handlers module (same order as the builder). */
export const PLOY_HANDLERS_PATHS = [
	"ploy.ts",
	"ploy.js",
	"src/ploy.ts",
	"src/ploy.js",
	"app/ploy.ts",
	"app/ploy.js",
	"worker/index.ts",
	"worker/index.js",
	"worker/index.mts",
	"worker/index.mjs",
];

interface HandlerExports {
	message?: unknown;
	workflows?: unknown;
	scheduled?: unknown;
	email?: unknown;
	auth?: unknown;
}

function hasHandlerExport(module: HandlerExports): boolean {
	return Boolean(
		module.message ??
			module.workflows ??
			module.scheduled ??
			module.email ??
			module.auth,
	);
}

/**
 * Import the first handlers file found in the working directory.
 *
 * Returns `null` when no candidate exists or none exports a handler. A file that
 * exists but cannot be imported is reported to `onError`.
 */
export async function importPloyHandlers<T>(
	onError?: (path: string, error: unknown) => void,
): Promise<{
	handlers: T;
	path: string;
} | null> {
	try {
		const fs = await import("node:fs/promises");
		const path = await import("node:path");

		const cwd = process.cwd();

		for (const handlerPath of PLOY_HANDLERS_PATHS) {
			const fullPath = path.resolve(cwd, handlerPath);
			try {
				// eslint-disable-next-line no-await-in-loop
				await fs.access(fullPath);
			} catch {
				continue;
			}
			try {
				// Use file:// URL for cross-platform compatibility. Built as a
				// variable rather than inline so bundlers don't try to resolve
				// the specifier statically.
				const fileUrl = `file://${fullPath}`;
				// eslint-disable-next-line no-await-in-loop
				const module = (await import(fileUrl)) as Record<string, unknown>;
				const handlers = (module.default ?? module) as HandlerExports;

				if (hasHandlerExport(handlers)) {
					return { handlers: handlers as T, path: handlerPath };
				}
			} catch (error) {
				onError?.(handlerPath, error);
			}
		}

		return null;
	} catch {
		return null;
	}
}
