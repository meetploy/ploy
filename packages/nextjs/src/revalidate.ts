/**
 * On-demand revalidation for `nextjs.cache: isr` deployments from code that
 * runs outside a Next.js request: cron (`scheduled`), queue (`message`),
 * workflow and timer handlers.
 *
 * Next's own `revalidateTag`/`revalidatePath` from `next/cache` throw outside
 * a request, so these write the tag records straight through the private
 * cache facade the Ploy handler defines on the deployment's env. Inside a
 * route handler or server action, keep using `next/cache`.
 *
 * The cache is an optimization: a failed write is logged and reported as
 * `false`, never thrown. Only invalid input throws.
 */

import { getPloyContext } from "./context.js";

/** The handler's non-enumerable facade (`NEXTJS_CACHE_FACADE_NAME`). */
export const NEXTJS_CACHE_FACADE_NAME = "__PLOY_NEXT_CACHE";

/** `NEXT_CACHE_IMPLICIT_TAG_ID`, next/dist/lib/constants.js:283. */
const NEXT_CACHE_IMPLICIT_TAG_ID = "_N_T_";

/**
 * `NEXT_CACHE_TAG_MAX_LENGTH`, next/dist/lib/constants.js:281, and the most
 * the Ploy cache stores per tag.
 */
export const MAX_REVALIDATE_TAG_LENGTH = 256;

export type RevalidatePathType = "layout" | "page";

interface NextjsCacheTags {
	/** Resolves to `true` once stored; anything else is a failure. */
	revalidate: (tags: string[]) => Promise<unknown>;
}

interface NextjsCacheFacade {
	tags: NextjsCacheTags;
}

const OUT_OF_CLASS_CHAR = /[^\t\x20-\x7e]/;
const OUT_OF_CLASS_RUN = /[^\t\x20-\x7e]+/g;

/**
 * Next's `encodeHeaderSafe` (next/dist/server/lib/encode-header-safe.js):
 * Next stores and compares tags in this form, so a tag written here must be
 * encoded the same way to match the tags on a cached page.
 */
function encodeHeaderSafe(value: string): string {
	return OUT_OF_CLASS_CHAR.test(value)
		? value.replace(OUT_OF_CLASS_RUN, (run) => encodeURIComponent(run))
		: value;
}

/** Next's `removeTrailingSlash` (shared/lib/router/utils/remove-trailing-slash.js). */
function removeTrailingSlash(route: string): string {
	return route.endsWith("/") && route.length > 1 ? route.slice(0, -1) : route;
}

function assertTag(tag: unknown, name: string): asserts tag is string {
	if (typeof tag !== "string" || tag.length === 0) {
		throw new TypeError(`${name} must be a non-empty string`);
	}
	if (tag.length > MAX_REVALIDATE_TAG_LENGTH) {
		throw new RangeError(
			`${name} must be at most ${MAX_REVALIDATE_TAG_LENGTH} characters, got ${tag.length}`,
		);
	}
}

/**
 * The tags Next's `revalidatePath(path, type)` revalidates, exactly as
 * next/dist/server/web/spec-extension/revalidate.js:79-98 (Next 16.4.5)
 * derives them: `_N_T_` + the path without its trailing slash, `/<type>`
 * appended when given, and the `/` ↔ `/index` twin.
 */
export function implicitPathTags(
	path: string,
	type?: RevalidatePathType,
): string[] {
	let normalizedPath = `${NEXT_CACHE_IMPLICIT_TAG_ID}${encodeHeaderSafe(removeTrailingSlash(path))}`;
	if (type) {
		normalizedPath += `${normalizedPath.endsWith("/") ? "" : "/"}${type}`;
	}
	const tags = [normalizedPath];
	if (normalizedPath === `${NEXT_CACHE_IMPLICIT_TAG_ID}/`) {
		tags.push(`${NEXT_CACHE_IMPLICIT_TAG_ID}/index`);
	} else if (normalizedPath === `${NEXT_CACHE_IMPLICIT_TAG_ID}/index`) {
		tags.push(`${NEXT_CACHE_IMPLICIT_TAG_ID}/`);
	}
	return tags;
}

type Lookup =
	| { kind: "facade"; facade: NextjsCacheFacade }
	| { kind: "dev" }
	| { kind: "unavailable" };

function findFacade(): Lookup {
	let env: unknown;
	try {
		env = getPloyContext().env;
	} catch {
		return { kind: "unavailable" };
	}
	const devContext = (
		globalThis as unknown as Record<string, { env?: unknown } | undefined>
	).__PLOY_DEV_CONTEXT__;
	if (devContext && devContext.env === env) {
		return { kind: "dev" };
	}
	const facade =
		env && typeof env === "object"
			? (env as Record<string, unknown>)[NEXTJS_CACHE_FACADE_NAME]
			: undefined;
	if (
		facade &&
		typeof facade === "object" &&
		typeof (facade as Partial<NextjsCacheFacade>).tags?.revalidate ===
			"function"
	) {
		return { kind: "facade", facade: facade as NextjsCacheFacade };
	}
	return { kind: "unavailable" };
}

let warnedUnavailable = false;

function warn(message: string): void {
	try {
		// eslint-disable-next-line no-console
		console.warn(`[ploy] ${message}`);
	} catch {
		// Logging must never break the caller.
	}
}

async function revalidateTags(
	tags: string[],
	expression: string,
): Promise<boolean> {
	const lookup = findFacade();
	if (lookup.kind === "dev") {
		try {
			// eslint-disable-next-line no-console
			console.info(
				`[ploy dev] ${expression} is a no-op in ploy dev: next dev keeps its own cache`,
			);
		} catch {
			// Logging must never break the caller.
		}
		return false;
	}
	if (lookup.kind === "unavailable") {
		if (!warnedUnavailable) {
			warnedUnavailable = true;
			warn(
				`${expression} did nothing: the Ploy Next.js cache is only available to deployments built with \`nextjs.cache: isr\` in ploy.yaml`,
			);
		}
		return false;
	}
	try {
		if ((await lookup.facade.tags.revalidate(tags)) === true) {
			return true;
		}
		warn(`${expression} was not applied: the cache did not store it`);
	} catch (error) {
		warn(
			`${expression} was not applied: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return false;
}

/**
 * Revalidates every cached page and data entry of this project tagged `tag`,
 * from a cron, queue, workflow or timer handler. The next request renders
 * fresh. Tags are project-wide, so this also covers previews and rollback
 * targets of the same project, but never another project.
 *
 * Resolves to `true` once the cache recorded it, `false` when it could not
 * (the deployment does not use `nextjs.cache: isr`, `ploy dev`, or a cache
 * error, which is logged). Throws only for an empty tag or one longer than
 * 256 characters.
 *
 * @example
 * ```ts
 * import { revalidateTag } from "@meetploy/nextjs";
 *
 * export default {
 *   async scheduled(_event, env) {
 *     if (await pricesChanged(env)) await revalidateTag("prices");
 *   },
 * } satisfies Ploy;
 * ```
 */
export async function revalidateTag(tag: string): Promise<boolean> {
	assertTag(tag, "revalidateTag: tag");
	const encoded = encodeHeaderSafe(tag);
	assertTag(encoded, "revalidateTag: tag");
	return await revalidateTags(
		[encoded],
		`revalidateTag(${JSON.stringify(tag)})`,
	);
}

/**
 * Revalidates the cached pages of `path` (and, with `type`, every page under
 * a layout or a dynamic page such as `/blog/[slug]`), from a cron, queue,
 * workflow or timer handler, using the same implicit tags as Next's
 * `revalidatePath`.
 *
 * Resolves like {@link revalidateTag}. Throws only for an empty path or one
 * whose tag would exceed 256 characters.
 */
export async function revalidatePath(
	path: string,
	type?: RevalidatePathType,
): Promise<boolean> {
	if (typeof path !== "string" || path.length === 0) {
		throw new TypeError("revalidatePath: path must be a non-empty string");
	}
	if (type !== undefined && type !== "layout" && type !== "page") {
		throw new TypeError('revalidatePath: type must be "layout" or "page"');
	}
	const tags = implicitPathTags(path, type);
	for (const tag of tags) {
		assertTag(tag, "revalidatePath: path tag");
	}
	return await revalidateTags(
		tags,
		`revalidatePath(${JSON.stringify(path)}${type ? `, ${JSON.stringify(type)}` : ""})`,
	);
}
