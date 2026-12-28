import type { ResolvedDeployment } from "@/api.js";

/**
 * Named export of every generated wrapper module. It answers by itself, so
 * invoking it loads and starts a deployment's worker (evaluating all of its
 * top-level code) without running any customer handler.
 */
export const PREFLIGHT_ENTRYPOINT = "PloyPreflight";

export const PREFLIGHT_PATH = "/preflight";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const RESOLVE_TIMEOUT_MS = 10_000;
const MAX_ERROR_CHARS = 4_000;

export interface PreflightTarget {
	projectId: string;
	deploymentId: string;
}

/**
 * - `started`: the worker loaded and its top-level code ran.
 * - `skipped`: the deployment has no worker to start (a static site).
 * - `startup_failed`: the deployment itself cannot start; serving it would
 *   fail every request the same way.
 * - `not_found`: no deployment in a state the preflight may load.
 * - `unavailable`: a platform dependency failed, so nothing is known about the
 *   deployment.
 */
export type PreflightOutcome =
	| "started"
	| "skipped"
	| "startup_failed"
	| "not_found"
	| "unavailable"
	| "invalid_request";

export interface PreflightResponseBody {
	outcome: PreflightOutcome;
	error?: string;
}

const STATUS: Record<PreflightOutcome, number> = {
	started: 200,
	skipped: 200,
	startup_failed: 422,
	not_found: 404,
	unavailable: 503,
	invalid_request: 400,
};

export interface PreflightDependencies {
	/** Null when the deployment does not exist; throws when unavailable. */
	resolve: (target: PreflightTarget) => Promise<ResolvedDeployment | null>;
	/** Loads and starts the worker; throws whatever stopped it. */
	start: (
		deployment: ResolvedDeployment & { deploymentId: string },
	) => Promise<void>;
	/** True for failures of a platform dependency rather than the deployment. */
	isUnavailable: (error: unknown) => boolean;
	describe: (error: unknown) => string;
}

function respond(outcome: PreflightOutcome, error?: string): Response {
	const body: PreflightResponseBody = {
		outcome,
		...(error === undefined ? {} : { error: error.slice(0, MAX_ERROR_CHARS) }),
	};
	return Response.json(body, {
		status: STATUS[outcome],
		headers: { "Cache-Control": "no-store" },
	});
}

function parseTarget(body: unknown): PreflightTarget | null {
	if (typeof body !== "object" || body === null) {
		return null;
	}
	const { projectId, deploymentId } = body as Record<string, unknown>;
	if (
		typeof projectId !== "string" ||
		typeof deploymentId !== "string" ||
		!ID_PATTERN.test(projectId) ||
		!ID_PATTERN.test(deploymentId)
	) {
		return null;
	}
	return { projectId, deploymentId };
}

/**
 * Loads a deployment the builder has just uploaded through the same code path
 * that serves it, before it can receive traffic, and reports whether it
 * starts. A deployment that is not live yet is resolved too.
 */
export async function handlePreflightRequest(
	request: Request,
	deps: PreflightDependencies,
): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname !== PREFLIGHT_PATH) {
		return respond("invalid_request", "Unknown preflight path");
	}
	if (request.method !== "POST") {
		return respond("invalid_request", "Preflight requires POST");
	}
	let target: PreflightTarget | null;
	try {
		target = parseTarget(await request.json());
	} catch {
		target = null;
	}
	if (!target) {
		return respond("invalid_request", "Invalid preflight target");
	}

	let deployment: ResolvedDeployment | null;
	try {
		deployment = await deps.resolve(target);
	} catch (error) {
		// eslint-disable-next-line no-console
		console.warn("[preflight] Deployment resolution failed", {
			...target,
			error: error instanceof Error ? error.message : String(error),
		});
		return respond("unavailable", "Deployment resolver is unavailable");
	}
	if (
		!deployment ||
		deployment.projectId !== target.projectId ||
		deployment.deploymentId !== target.deploymentId
	) {
		return respond("not_found", "Deployment not found");
	}
	if (deployment.projectKind !== "dynamic") {
		return respond("skipped");
	}

	try {
		await deps.start({ ...deployment, deploymentId: target.deploymentId });
	} catch (error) {
		if (deps.isUnavailable(error)) {
			// eslint-disable-next-line no-console
			console.warn("[preflight] Platform dependency failed", target);
			return respond("unavailable", deps.describe(error));
		}
		// The message comes from the deployment's own code, so it goes back to
		// its build log only.
		// eslint-disable-next-line no-console
		console.info("[preflight] Deployment failed to start", target);
		return respond("startup_failed", deps.describe(error));
	}
	return respond("started");
}

/**
 * Resolves a deployment for the preflight: like a runtime resolution, but for
 * a deployment that is still being deployed. Never served from or written to a
 * cache that serves traffic.
 */
export async function resolvePreflightDeployment(
	internal: {
		fetch: (url: string, init?: RequestInit) => Promise<Response>;
	},
	target: PreflightTarget,
): Promise<ResolvedDeployment | null> {
	const response = await internal.fetch(
		`http://internal/deployment-resolver/preflight/${encodeURIComponent(target.projectId)}/${encodeURIComponent(target.deploymentId)}`,
		{ signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS) },
	);
	if (response.status === 404) {
		await response.body?.cancel();
		return null;
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Deployment resolver answered ${String(response.status)}`);
	}
	return (await response.json()) as ResolvedDeployment;
}
