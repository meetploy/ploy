/**
 * The Ploy handler route in a Next.js app.
 *
 * Queue messages, workflow steps, and cron triggers are delivered over HTTP to
 * `/ploy-handler` during local development, so the app needs a route that
 * re-exports the handlers from this package. `initPloyForDev()` writes it on
 * first run — the file is a one-line re-export and is safe to commit.
 */

const APP_DIRS = ["app", "src/app"];
const ROUTE_FILENAMES = ["route.ts", "route.js", "route.mts", "route.mjs"];
const CATCH_ALL_SEGMENT = "[[...path]]";

const ROUTE_CONTENTS = `/**
 * Ploy development handler route, created by @meetploy/nextjs.
 *
 * Delivers queue messages, workflow steps, and cron triggers to the handlers
 * exported from your ploy.ts (or worker/index.ts) while running locally.
 */
export { GET, POST } from "@meetploy/nextjs/handler";
`;

export interface HandlerRouteResult {
	status: "created" | "exists" | "skipped";
	/** Path relative to the project root, when one was found or written. */
	path?: string;
}

/**
 * Create the handler route if the app router is in use and no route exists.
 *
 * Returns `skipped` for a project with no app directory (the pages router),
 * where the caller should fall back to telling the user what to add.
 */
export async function ensurePloyHandlerRoute(): Promise<HandlerRouteResult> {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");

	const cwd = process.cwd();

	for (const appDir of APP_DIRS) {
		const base = path.resolve(cwd, appDir);
		// eslint-disable-next-line no-await-in-loop
		if (!(await isDirectory(base))) {
			continue;
		}

		const handlerDir = path.join(base, "ploy-handler");
		for (const dir of [path.join(handlerDir, CATCH_ALL_SEGMENT), handlerDir]) {
			for (const filename of ROUTE_FILENAMES) {
				const candidate = path.join(dir, filename);
				// eslint-disable-next-line no-await-in-loop
				if (await exists(candidate)) {
					return { status: "exists", path: path.relative(cwd, candidate) };
				}
			}
		}

		// eslint-disable-next-line no-await-in-loop
		const extension = (await exists(path.resolve(cwd, "tsconfig.json")))
			? "ts"
			: "js";
		const target = path.join(
			handlerDir,
			CATCH_ALL_SEGMENT,
			`route.${extension}`,
		);

		// eslint-disable-next-line no-await-in-loop
		await fs.mkdir(path.dirname(target), { recursive: true });
		// eslint-disable-next-line no-await-in-loop
		await fs.writeFile(target, ROUTE_CONTENTS, "utf-8");

		return { status: "created", path: path.relative(cwd, target) };
	}

	return { status: "skipped" };
}

/**
 * Whether the app has a route for `/ploy-handler`, wherever it keeps it: the
 * one written above, one in a route group, or one of the pages router.
 */
export async function hasPloyHandlerRoute(): Promise<boolean> {
	const fs = await import("node:fs/promises");
	const path = await import("node:path");

	const routes: [dir: string, route: RegExp][] = [
		["app", /(?:^|[\\/])ploy-handler[\\/](?:.+[\\/])?route\.[cm]?[jt]s$/],
		["pages", /^ploy-handler(?:[\\/].+)?\.[cm]?[jt]sx?$/],
	];
	const found = await Promise.all(
		routes.flatMap(([dir, route]) =>
			[dir, `src/${dir}`].map(async (base) => {
				const files = await fs
					.readdir(path.resolve(process.cwd(), base), { recursive: true })
					.catch(() => []);
				return files.some((file) => route.test(file));
			}),
		),
	);
	return found.includes(true);
}

async function isDirectory(target: string): Promise<boolean> {
	const fs = await import("node:fs/promises");
	try {
		return (await fs.stat(target)).isDirectory();
	} catch {
		return false;
	}
}

async function exists(target: string): Promise<boolean> {
	const fs = await import("node:fs/promises");
	try {
		await fs.access(target);
		return true;
	} catch {
		return false;
	}
}
