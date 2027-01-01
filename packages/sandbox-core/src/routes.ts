import { Hono } from "hono";

import {
	BUILD_SANDBOX_PREFIX,
	isSandboxMachineType,
	SANDBOX_MACHINE_TYPES,
	verifySandboxToken,
} from "@meetploy/shared";

import { PRIVATE_EXECUTION_SANDBOX_PREFIX } from "./execution-ledger.js";
import { validateInspectionOptions } from "./inspection.js";
import {
	describeLaunchCause,
	isStartTimeout,
	SandboxCreationPendingError,
	SandboxGuardError,
	SandboxLaunchError,
} from "./launch-error.js";
import { defaultLogger, redactCredentials, type SandboxLogger } from "./log.js";
import { ProcessStartError } from "./process-start.js";

import type { SandboxManager } from "./manager.js";
import type {
	GitCheckoutOptions,
	SandboxExecRequest,
	SandboxGuard,
	SandboxFileReadRequest,
	SandboxFileWriteRequest,
	SandboxLaunchOptions,
	SandboxScope,
	SandboxProcessStartRequest,
	SandboxInspectOptions,
} from "@meetploy/shared";
import type { Context } from "hono";

function badRequest(message: string) {
	return Response.json({ error: message }, { status: 400 });
}

const isProduction = () => process.env.NODE_ENV === "production";

function unauthorized(c: Context) {
	const { reason, detail } = describeAuthFailure(c);
	defaultLogger.warn("Sandbox request unauthorized", detail);
	// Outside production the reason is returned so a misconfiguration is visible
	// in the worker's error; in production it only goes to the logs.
	return Response.json(
		isProduction()
			? { error: "Unauthorized sandbox request" }
			: { error: "Unauthorized sandbox request", reason },
		{ status: 401 },
	);
}

/**
 * A provider outage (gateway error or unreachable API) rather than a request
 * that will keep failing. Callers may retry these.
 */
export function isProviderUnavailable(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; current instanceof Error && depth < 5; depth++) {
		if ("code" in current && current.code === "unavailable") {
			return true;
		}
		const status = (current as { response?: { status?: unknown } }).response
			?.status;
		if (status === 502 || status === 503 || status === 504) {
			return true;
		}
		if (current instanceof TypeError && current.message === "fetch failed") {
			return true;
		}
		current = current.cause;
	}
	return false;
}

interface StartRefusal {
	code: "start_limit" | "capacity";
	startLimit?: { window: string; limit: number; used: number };
}

/**
 * The provider's refusal to start a machine that a caller can act on. The
 * manager wraps every failed start, so the refusal is its cause.
 */
function startRefusal(error: unknown): StartRefusal | undefined {
	const failure = error instanceof SandboxLaunchError ? error.cause : error;
	if (!(failure instanceof Error) || !("code" in failure)) {
		return undefined;
	}
	return failure.code === "start_limit" || failure.code === "capacity"
		? (failure as Error & StartRefusal)
		: undefined;
}

/** Invalid caller launch options: a 400, never a provider error. */
export class SandboxLaunchOptionsError extends Error {}

/**
 * Log the failure with a request id and, in production, return only that id:
 * error text can carry paths, provider responses or command output.
 */
function serverError(
	action: string,
	error: unknown,
	logger: SandboxLogger = defaultLogger,
	isBuild = false,
) {
	const launchContext =
		error instanceof SandboxLaunchError
			? { ...error.context, cause: describeLaunchCause(error) }
			: {};
	if (error instanceof SandboxLaunchOptionsError) {
		return badRequest(error.message);
	}
	if (error instanceof SandboxGuardError) {
		return Response.json(
			{ error: error.message, code: error.code },
			{ status: 409 },
		);
	}
	if (isBuild && error instanceof SandboxCreationPendingError) {
		return Response.json(
			{ error: error.message, code: "creation_pending" },
			{ status: 409 },
		);
	}
	if (error instanceof ProcessStartError) {
		const status =
			error.code === "invalid_process_id"
				? 400
				: error.code === "process_conflict"
					? 409
					: 503;
		return Response.json(
			{ error: error.message, code: error.code },
			{ status },
		);
	}
	const refusal = startRefusal(error);
	if (
		(action === "launch" || action === "resume") &&
		refusal?.code === "start_limit"
	) {
		const { startLimit } = refusal;
		const subject = isBuild ? "Build sandbox" : "Sandbox";
		// The numbers are those of Ploy's own account with the provider, and this
		// text reaches build logs and the dashboard.
		const window =
			startLimit && !isProduction()
				? ` (${String(startLimit.used)}/${String(startLimit.limit)} starts this ${startLimit.window})`
				: "";
		// Logged as an error so operators are notified: every launch fails until
		// the provider's start window resets or the plan is raised.
		logger.error(`${subject} start limit reached`, {
			action,
			...startLimit,
			...launchContext,
		});
		return Response.json(
			{
				error: `${subject} start limit reached${window}. The sandbox provider's plan limit on sandbox starts is exhausted; retry after it resets.`,
				code: "start_limit",
			},
			{ status: 429 },
		);
	}
	if (action === "launch" && refusal?.code === "capacity") {
		logger.warn("Sandbox launch failed: no capacity", launchContext);
		return Response.json(
			{ error: "Build capacity temporarily unavailable", code: "capacity" },
			{ status: 503 },
		);
	}
	const message = redactCredentials(
		error instanceof Error ? error.message : String(error),
	);
	const requestId = crypto.randomUUID();
	if (isProviderUnavailable(error)) {
		logger.warn(`Sandbox ${action} failed: provider unavailable`, {
			error: message,
			requestId,
			...launchContext,
		});
		return Response.json(
			{
				error: "Sandbox provider temporarily unavailable",
				code: "unavailable",
				requestId,
			},
			{ status: 503 },
		);
	}
	logger.error(`Sandbox ${action} failed`, {
		error: message,
		requestId,
		...launchContext,
		...(refusal ? { code: refusal.code } : {}),
	});
	// On every other call that starts the sandbox, status and text stay those of
	// any failed call; the code tells the caller to wait, not to try again at once.
	if (error instanceof SandboxLaunchError && refusal) {
		return Response.json(
			{
				error: isProduction() ? `Sandbox ${action} failed` : message,
				code: refusal.code,
				requestId,
			},
			{ status: 500 },
		);
	}
	return Response.json(
		{
			error: isProduction() ? `Sandbox ${action} failed` : message,
			...(action === "launch" && isStartTimeout(error)
				? { code: "start_timeout" }
				: error instanceof SandboxLaunchError
					? { code: error.code }
					: {}),
			requestId,
		},
		{ status: 500 },
	);
}

/** Sandbox ids reserved for Ploy itself (e.g. builds); workers can't use them. */
export const RESERVED_EXTERNAL_ID_PREFIX = BUILD_SANDBOX_PREFIX;

interface ResolvedScope {
	scope: SandboxScope;
	/**
	 * Caller is a trusted Ploy component (static token) or the single-tenant
	 * emulator, rather than a customer worker holding a signed scope token.
	 */
	trusted: boolean;
}

/** Body of the process routes; `launch` applies if the call wakes the sandbox. */
interface ProcessRequest {
	scope: SandboxScope;
	processId: string;
	launch?: SandboxLaunchOptions;
}

/**
 * Launch options a customer worker may set. Image, AI credentials and
 * keepAlive are reserved for trusted callers, and the idle timeout is clamped
 * so a worker can't keep a machine (and its billing) alive indefinitely.
 * `ttlSeconds` can only shorten the absolute sandbox lifetime: it is capped at
 * the provider default a launch without it gets, and project recipe policies
 * bound it again by their approved TTL. A worker may set it only where the
 * runtime enforces it (`enforcesTtl`, the advertised `launchTtlSeconds`); on
 * any other provider it is refused rather than silently ignored. The same goes
 * for `machineType` (`appliesMachineType`), which is limited to the sizes open
 * to workers; trusted callers such as builds may use others.
 */
function workerLaunch(
	resolved: ResolvedScope,
	launch: SandboxLaunchOptions | undefined,
	enforcesTtl: boolean,
	appliesMachineType: boolean,
): SandboxLaunchOptions | undefined {
	if (
		launch?.ttlSeconds !== undefined &&
		(!Number.isSafeInteger(launch.ttlSeconds) || launch.ttlSeconds < 1)
	) {
		throw new SandboxLaunchOptionsError(
			"launch.ttlSeconds must be a positive integer",
		);
	}
	if (!launch || resolved.trusted) {
		return launch;
	}
	if (launch.requireRunning || launch.resumeOnly) {
		// Dropping them would run the call without its condition.
		throw new SandboxLaunchOptionsError(
			"launch.requireRunning and launch.resumeOnly are for operators only",
		);
	}
	if (launch.ttlSeconds !== undefined && !enforcesTtl) {
		throw new SandboxLaunchOptionsError(
			"launch.ttlSeconds is not supported by this sandbox provider",
		);
	}
	if (launch.machineType !== undefined) {
		if (!isSandboxMachineType(launch.machineType)) {
			throw new SandboxLaunchOptionsError(
				`launch.machineType must be one of: ${SANDBOX_MACHINE_TYPES.join(", ")}`,
			);
		}
		if (!appliesMachineType) {
			throw new SandboxLaunchOptionsError(
				"launch.machineType is not supported by this sandbox provider",
			);
		}
	}
	const maxSleepAfterS = Number(process.env.SANDBOX_SLEEP_AFTER_S ?? 600);
	return {
		envVars: launch.envVars,
		sleepAfterS:
			typeof launch.sleepAfterS === "number"
				? Math.min(Math.max(launch.sleepAfterS, 60), maxSleepAfterS)
				: undefined,
		ttlSeconds:
			launch.ttlSeconds === undefined
				? undefined
				: Math.min(launch.ttlSeconds, workerTtlCeilingSeconds()),
		machineType: launch.machineType,
	};
}

/**
 * Longest TTL a worker may request: the absolute TTL a launch without one gets
 * (`BOAT_TTL_SECONDS`, else the 24 h provider default), so the option never
 * extends a sandbox's lifetime. Parsed as `BoatRuntime` parses it (any value
 * above 0) and rounded down, so a fractional setting cannot fall back to 24 h.
 */
export function workerTtlCeilingSeconds(): number {
	const configured = Number(process.env.BOAT_TTL_SECONDS);
	return Number.isFinite(configured) && configured > 0
		? Math.max(1, Math.floor(configured))
		: 24 * 60 * 60;
}

function hasScope(scope: unknown): scope is SandboxScope {
	if (!scope || typeof scope !== "object") {
		return false;
	}
	const s = scope as Record<string, unknown>;
	return (
		typeof s.organizationId === "string" &&
		typeof s.projectId === "string" &&
		typeof s.externalId === "string" &&
		typeof s.bindingName === "string"
	);
}

function bearerToken(c: Context): string | undefined {
	const auth = c.req.header("Authorization");
	return auth?.startsWith("Bearer ")
		? auth.slice("Bearer ".length).trim()
		: undefined;
}

/**
 * Constant-time comparison against the static SANDBOX_AUTH_TOKEN. Kept portable
 * (no Node `crypto`) so the same routes run in the emulator's bundled context.
 * The length check leaks the token length, which is irrelevant for a random
 * high-entropy secret.
 */
function isStaticAuthToken(token: string): boolean {
	const expected = process.env.SANDBOX_AUTH_TOKEN;
	if (!expected || expected.length !== token.length) {
		return false;
	}
	let mismatch = 0;
	for (let i = 0; i < token.length; i++) {
		mismatch |= token.charCodeAt(i) ^ expected.charCodeAt(i);
	}
	return mismatch === 0;
}

/**
 * Best-effort decode of a token's `exp` claim WITHOUT verifying its signature.
 * Used only to explain auth failures (expired vs bad signature) — never for any
 * trust decision.
 */
function unverifiedExp(token: string): number | undefined {
	try {
		const payloadB64 = token.split(".")[0];
		if (!payloadB64) {
			return undefined;
		}
		const padded =
			payloadB64.replace(/-/g, "+").replace(/_/g, "/") +
			"=".repeat((4 - (payloadB64.length % 4)) % 4);
		const payload = JSON.parse(atob(padded)) as { exp?: unknown };
		return typeof payload.exp === "number" ? payload.exp : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Classify why a sandbox request was rejected, with enough signal to tell apart
 * a stripped/absent token, a static-token mismatch, an unconfigured secret, an
 * expired token, and a signature mismatch (the classic "PLOY_AI_TOKEN_SECRET
 * differs between the handler that signs and the control plane that verifies").
 * Returns a short reason plus structured detail for logging. No secret material
 * is included.
 */
function describeAuthFailure(c: Context): {
	reason: string;
	detail: Record<string, unknown>;
} {
	const token = bearerToken(c);
	const secretConfigured = Boolean(process.env.PLOY_AI_TOKEN_SECRET);
	const staticConfigured = Boolean(process.env.SANDBOX_AUTH_TOKEN);
	const looksSigned = token ? token.includes(".") : false;

	let reason: string;
	if (!token) {
		reason =
			"no-bearer-token (header absent or stripped before the control plane)";
	} else if (!looksSigned) {
		reason = staticConfigured
			? "static-token-mismatch (Bearer != SANDBOX_AUTH_TOKEN)"
			: "received-static-style-token-but-SANDBOX_AUTH_TOKEN-unset";
	} else if (!secretConfigured) {
		reason = "PLOY_AI_TOKEN_SECRET-unset-on-control-plane";
	} else {
		const exp = unverifiedExp(token);
		reason =
			exp !== undefined && exp < Date.now()
				? "signed-token-expired"
				: "signed-token-signature-or-scope-mismatch";
	}

	return {
		reason,
		detail: {
			path: c.req.path,
			externalId: c.req.param("externalId"),
			hasToken: Boolean(token),
			looksSigned,
			secretConfigured,
			staticConfigured,
			nodeEnv: process.env.NODE_ENV ?? "",
			reason,
		},
	};
}

/**
 * Whether the caller is a trusted Ploy component: it carries the static auth
 * token, or this is the single-tenant emulator (no token outside production).
 * Scope-less endpoints such as `/active` require this.
 */
function isTrustedCaller(c: Context): boolean {
	const token = bearerToken(c);
	if (token) {
		return isStaticAuthToken(token);
	}
	return !isProduction();
}

/**
 * Resolve the trusted scope for a request. In production the caller MUST present
 * either the static SANDBOX_AUTH_TOKEN (a long shared secret carried by a
 * trusted Ploy component such as apps/api, which derived the scope from a
 * verified project) or a valid signed scope token (Authorization: Bearer). With
 * the static token the body scope is trusted as-is; with a signed token the
 * org/project/deployment are taken from the token — not the body — so a worker
 * can't forge another tenant's scope. The static token is also what lets the
 * control plane sit behind an open port without an IP firewall: callers without
 * a token get 401. Without any token, the body scope is trusted only outside
 * production (the single-tenant emulator).
 */
async function resolveCallerScope(
	c: Context,
	bodyScope: unknown,
): Promise<ResolvedScope | null> {
	const token = bearerToken(c);

	if (token) {
		if (isStaticAuthToken(token)) {
			return hasScope(bodyScope) ? { scope: bodyScope, trusted: true } : null;
		}
		const payload = await verifySandboxToken(token);
		if (!payload) {
			return null;
		}
		const s = (bodyScope ?? {}) as Record<string, unknown>;
		return {
			scope: {
				organizationId: payload.organizationId,
				projectId: payload.projectId,
				deploymentId: payload.deploymentId,
				bindingName:
					typeof s.bindingName === "string" ? s.bindingName : "Sandbox",
				externalId: c.req.param("externalId") ?? "",
			},
			trusted: false,
		};
	}

	if (isProduction()) {
		return null;
	}
	return hasScope(bodyScope) ? { scope: bodyScope, trusted: true } : null;
}

export interface SandboxRouteOptions {
	/** Revalidate the signed scope against current control-plane ownership. */
	authorizeScope?: (scope: SandboxScope) => Promise<boolean>;
	onAuthorizedScope?: (context: Context, scope: SandboxScope) => void;
	/** Structured logger for request failures; defaults to stderr. */
	logger?: SandboxLogger;
	/** Guards of the service's other routes, advertised with those of these. */
	guards?: SandboxGuard[];
}

/** An operator's condition on one call. */
interface RouteGuard {
	launch?: Pick<SandboxLaunchOptions, "requireRunning" | "resumeOnly">;
	confirmErasure?: true;
}

/**
 * HTTP routes for a sandbox manager, mounted at `/v1/sandboxes`. Used by both
 * the control plane (apps/sandbox) and the emulator's mock server.
 */
export function createSandboxRoutes(
	manager: SandboxManager,
	options: SandboxRouteOptions = {},
): Hono {
	const routes = new Hono();
	const log = options.logger ?? defaultLogger;
	// Every route that can launch or resume the sandbox (anything reaching
	// `ensureRunning`) takes the caller's launch options through this, so a
	// worker's TTL and machine size apply however the sandbox is woken.
	const launchFor = (
		resolved: ResolvedScope,
		launch: SandboxLaunchOptions | undefined,
		guard?: RouteGuard,
	) =>
		workerLaunch(
			resolved,
			guard?.launch ? { ...launch, ...guard.launch } : launch,
			manager.launchTtlSeconds,
			manager.launchMachineType,
		);

	// What this provider applies, for the worker binding's `capabilities`.
	routes.get("/capabilities", (c: Context) =>
		c.json({
			launchTtlSeconds: manager.launchTtlSeconds,
			launchMachineType: manager.launchMachineType,
			guards: [...manager.guards, ...(options.guards ?? [])],
		}),
	);

	/**
	 * Mounts a route twice: as it is, and under `guarded/` with an operator's
	 * condition. A service from before the condition has no such path, so it
	 * answers 404 instead of acting without it.
	 */
	const guardable = (
		path: string,
		guard: RouteGuard,
		handler: (c: Context, guard?: RouteGuard) => Promise<Response>,
	) => {
		routes.post(`/:externalId/${path}`, async (c: Context) => await handler(c));
		routes.post(`/:externalId/guarded/${path}`, async (c: Context) =>
			isTrustedCaller(c) ? await handler(c, guard) : unauthorized(c),
		);
	};
	const requireRunning: RouteGuard = { launch: { requireRunning: true } };

	async function resolveScope(
		c: Context,
		bodyScope: unknown,
	): Promise<ResolvedScope | null> {
		const resolved = await resolveCallerScope(c, bodyScope);
		if (
			resolved?.scope.externalId.startsWith(PRIVATE_EXECUTION_SANDBOX_PREFIX)
		) {
			return null;
		}
		if (
			resolved &&
			!resolved.trusted &&
			resolved.scope.externalId.startsWith(RESERVED_EXTERNAL_ID_PREFIX)
		) {
			return null;
		}
		if (
			resolved &&
			options.authorizeScope &&
			!(await options.authorizeScope(resolved.scope))
		) {
			return null;
		}
		if (resolved) {
			options.onAuthorizedScope?.(c, resolved.scope);
		}
		return resolved;
	}

	// Whether the provider could start a sandbox now. An older service answers 404
	// here, which the worker binding reports as "unsupported".
	routes.post("/can-start", async (c: Context) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		if (!(await resolveScope(c, body.scope))) {
			return unauthorized(c);
		}
		return Response.json(await manager.canStart());
	});

	// Given candidate sandbox ids, return the subset with a command in flight.
	// Used by the management API to show a true active/idle state.
	routes.post("/active", async (c: Context) => {
		if (!isTrustedCaller(c)) {
			return unauthorized(c);
		}
		let ids: string[] = [];
		try {
			const body = await c.req.json<{ ids?: string[] }>();
			if (Array.isArray(body.ids)) {
				ids = body.ids;
			}
		} catch {
			// Empty/malformed body → treat as no candidates (never 500 a read).
		}
		return Response.json({ active: manager.activeIds(ids) });
	});

	routes.post("/:externalId/launch", async (c: Context) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			launch?: SandboxLaunchOptions;
		}>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		try {
			return Response.json(
				await manager.launch(scope, launchFor(resolved, body.launch)),
			);
		} catch (error) {
			return serverError(
				"launch",
				error,
				log,
				scope.externalId.startsWith(RESERVED_EXTERNAL_ID_PREFIX),
			);
		}
	});

	guardable("resume", { launch: { resumeOnly: true } }, async (c, guard) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			launch?: SandboxLaunchOptions;
		}>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		try {
			return Response.json(
				await manager.launch(scope, launchFor(resolved, body.launch, guard)),
			);
		} catch (error) {
			return serverError(
				"resume",
				error,
				log,
				scope.externalId.startsWith(RESERVED_EXTERNAL_ID_PREFIX),
			);
		}
	});

	routes.post("/:externalId/info", async (c: Context) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		try {
			return Response.json({ sandbox: await manager.info(scope) });
		} catch (error) {
			return serverError("info", error, log);
		}
	});

	routes.post("/:externalId/sessions", async (c: Context) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			options?: { cwd?: string; env?: Record<string, string> };
			launch?: SandboxLaunchOptions;
		}>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		try {
			return Response.json(
				await manager.createSession(
					scope,
					body.options,
					launchFor(resolved, body.launch),
				),
			);
		} catch (error) {
			return serverError("sessions", error, log);
		}
	});

	guardable("exec", requireRunning, async (c, guard) => {
		const body = await c.req.json<SandboxExecRequest>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.command !== "string") {
			return badRequest("command is required");
		}
		try {
			return Response.json(
				await manager.exec(
					scope,
					body.command,
					body.options,
					launchFor(resolved, body.launch, guard),
					body.sessionId,
				),
			);
		} catch (error) {
			return serverError("exec", error, log);
		}
	});

	routes.post("/:externalId/exec-stream", async (c: Context) => {
		const body = await c.req.json<SandboxExecRequest>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.command !== "string") {
			return badRequest("command is required");
		}
		try {
			const stream = await manager.execStream(
				scope,
				body.command,
				body.options,
				launchFor(resolved, body.launch),
				body.sessionId,
			);
			return new Response(stream, {
				headers: { "Content-Type": "application/octet-stream" },
			});
		} catch (error) {
			return serverError("exec-stream", error, log);
		}
	});

	guardable("files/write", requireRunning, async (c, guard) => {
		const body = await c.req.json<SandboxFileWriteRequest>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.path !== "string" || typeof body.content !== "string") {
			return badRequest("path and content are required");
		}
		try {
			await manager.writeFile(
				scope,
				body.path,
				body.content,
				launchFor(resolved, body.launch, guard),
				body.sessionId,
			);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("files/write", error, log);
		}
	});

	routes.post("/:externalId/files/read", async (c: Context) => {
		const body = await c.req.json<SandboxFileReadRequest>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.path !== "string") {
			return badRequest("path is required");
		}
		try {
			return Response.json(
				await manager.readFile(
					scope,
					body.path,
					body.sessionId,
					launchFor(resolved, body.launch),
				),
			);
		} catch (error) {
			return serverError("files/read", error, log);
		}
	});

	routes.post("/:externalId/files/delete", async (c: Context) => {
		const body = await c.req.json<SandboxFileReadRequest>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.path !== "string") {
			return badRequest("path is required");
		}
		try {
			await manager.deleteFile(
				scope,
				body.path,
				body.sessionId,
				launchFor(resolved, body.launch),
			);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("files/delete", error, log);
		}
	});

	routes.post("/:externalId/files/mkdir", async (c: Context) => {
		const body = await c.req.json<
			SandboxFileReadRequest & { recursive?: boolean }
		>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.path !== "string") {
			return badRequest("path is required");
		}
		try {
			await manager.mkdir(
				scope,
				body.path,
				{ recursive: body.recursive },
				body.sessionId,
				launchFor(resolved, body.launch),
			);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("files/mkdir", error, log);
		}
	});

	routes.post("/:externalId/files/list", async (c: Context) => {
		const body = await c.req.json<SandboxFileReadRequest>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.path !== "string") {
			return badRequest("path is required");
		}
		try {
			const entries = await manager.listFiles(
				scope,
				body.path,
				body.sessionId,
				launchFor(resolved, body.launch),
			);
			return Response.json({ entries });
		} catch (error) {
			return serverError("files/list", error, log);
		}
	});

	routes.post("/:externalId/git-checkout", async (c: Context) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			repoUrl: string;
			options?: GitCheckoutOptions;
			launch?: SandboxLaunchOptions;
			sessionId?: string;
		}>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.repoUrl !== "string") {
			return badRequest("repoUrl is required");
		}
		try {
			await manager.gitCheckout(
				scope,
				body.repoUrl,
				body.options,
				launchFor(resolved, body.launch),
				body.sessionId,
			);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("git-checkout", error, log);
		}
	});

	routes.post("/:externalId/env", async (c: Context) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			vars: Record<string, string>;
			sessionId?: string;
			launch?: SandboxLaunchOptions;
		}>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.vars !== "object") {
			return badRequest("vars are required");
		}
		try {
			await manager.setEnvVars(
				scope,
				body.vars,
				body.sessionId,
				launchFor(resolved, body.launch),
			);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("env", error, log);
		}
	});

	guardable("processes/start", requireRunning, async (c, guard) => {
		const body = await c.req.json<SandboxProcessStartRequest>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.command !== "string") {
			return badRequest("command is required");
		}
		try {
			return Response.json(
				await manager.startProcess(
					scope,
					body.command,
					body.options,
					launchFor(resolved, body.launch, guard),
					body.sessionId,
				),
			);
		} catch (error) {
			return serverError("processes/start", error, log);
		}
	});

	routes.post("/:externalId/inspect", async (c: Context) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			processId?: unknown;
			markerPath?: unknown;
			run?: unknown;
		}>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		if (body.processId !== undefined && typeof body.processId !== "string") {
			return badRequest("processId must be a string");
		}
		if (body.markerPath !== undefined && typeof body.markerPath !== "string") {
			return badRequest("markerPath must be an absolute string");
		}
		if (body.run !== undefined && typeof body.run !== "boolean") {
			return badRequest("run must be a boolean");
		}
		const inspectionOptions: SandboxInspectOptions = {
			processId: body.processId,
			markerPath: body.markerPath,
			run: body.run,
		};
		try {
			validateInspectionOptions(inspectionOptions);
		} catch (error) {
			return badRequest(
				error instanceof Error ? error.message : "Invalid inspection options",
			);
		}
		try {
			return Response.json(
				await manager.inspect(resolved.scope, inspectionOptions),
			);
		} catch (error) {
			return serverError("inspect", error, log);
		}
	});

	// Reads what the provider recorded; an older service answers 404 here, which
	// the worker binding reports as "unsupported".
	routes.post("/:externalId/resource-record", async (c: Context) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		try {
			return Response.json(await manager.resourceRecord(resolved.scope));
		} catch (error) {
			return serverError("resource-record", error, log);
		}
	});

	// Answers from Ploy's own data; an older service answers 404 here as well.
	routes.post("/:externalId/deletion-state", async (c: Context) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		try {
			return Response.json(await manager.deletionState(resolved.scope));
		} catch (error) {
			return serverError("deletion-state", error, log);
		}
	});

	routes.post("/:externalId/processes/list", async (c: Context) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			launch?: SandboxLaunchOptions;
		}>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		try {
			return Response.json({
				processes: await manager.listProcesses(
					scope,
					launchFor(resolved, body.launch),
				),
			});
		} catch (error) {
			return serverError("processes/list", error, log);
		}
	});

	routes.post("/:externalId/processes/get", async (c: Context) => {
		const body = await c.req.json<ProcessRequest>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.processId !== "string") {
			return badRequest("processId is required");
		}
		try {
			return Response.json({
				process: await manager.getProcess(
					scope,
					body.processId,
					launchFor(resolved, body.launch),
				),
			});
		} catch (error) {
			return serverError("processes/get", error, log);
		}
	});

	routes.post("/:externalId/files/download", async (c: Context) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			path: string;
			maxBytes?: number;
		}>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved?.trusted) {
			return unauthorized(c);
		}
		if (typeof body.path !== "string") {
			return badRequest("path is required");
		}
		if (
			body.maxBytes !== undefined &&
			(!Number.isSafeInteger(body.maxBytes) || body.maxBytes <= 0)
		) {
			return badRequest("maxBytes must be a positive safe integer");
		}
		try {
			return new Response(
				await manager.download(
					resolved.scope,
					body.path,
					c.req.raw.signal,
					body.maxBytes,
				),
				{ headers: { "Content-Type": "application/octet-stream" } },
			);
		} catch (error) {
			return serverError("files/download", error, log);
		}
	});
	routes.post("/:externalId/processes/peek", async (c: Context) => {
		const body = await c.req.json<{ scope: SandboxScope; processId: string }>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved?.trusted) {
			return unauthorized(c);
		}
		if (typeof body.processId !== "string") {
			return badRequest("processId is required");
		}
		try {
			return Response.json({
				process: await manager.peekProcess(resolved.scope, body.processId),
			});
		} catch (error) {
			return serverError("processes/peek", error, log);
		}
	});

	routes.post("/:externalId/processes/logs", async (c: Context) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			processId: string;
			offset?: number;
			maxBytes?: number;
			launch?: SandboxLaunchOptions;
		}>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.processId !== "string") {
			return badRequest("processId is required");
		}
		try {
			if (body.offset !== undefined) {
				if (!resolved.trusted) {
					return unauthorized(c);
				}
				return Response.json(
					await manager.processLogChunk(
						scope,
						body.processId,
						body.offset,
						body.maxBytes ?? 65536,
					),
				);
			}
			return Response.json(
				await manager.getProcessLogs(
					scope,
					body.processId,
					launchFor(resolved, body.launch),
				),
			);
		} catch (error) {
			return serverError("processes/logs", error, log);
		}
	});

	routes.post("/:externalId/processes/logs-stream", async (c: Context) => {
		const body = await c.req.json<ProcessRequest>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.processId !== "string") {
			return badRequest("processId is required");
		}
		try {
			const stream = await manager.streamProcessLogs(
				scope,
				body.processId,
				launchFor(resolved, body.launch),
			);
			return new Response(stream, {
				headers: { "Content-Type": "application/octet-stream" },
			});
		} catch (error) {
			return serverError("processes/logs-stream", error, log);
		}
	});

	guardable("processes/kill", requireRunning, async (c, guard) => {
		const body = await c.req.json<ProcessRequest>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (typeof body.processId !== "string") {
			return badRequest("processId is required");
		}
		try {
			await manager.killProcess(
				scope,
				body.processId,
				launchFor(resolved, body.launch, guard),
			);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("processes/kill", error, log);
		}
	});

	routes.post("/:externalId/stop", async (c: Context) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		try {
			await manager.stop(scope);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("stop", error, log);
		}
	});

	// A route of its own: an older service would ignore the run on `/stop` and
	// stop whatever runs now. Here it answers 404 and stops nothing.
	routes.post("/:externalId/stop-run", async (c: Context) => {
		const body = await c.req.json<{ scope: SandboxScope; run?: unknown }>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		if (typeof body.run !== "string" || body.run === "") {
			return badRequest("run must be the string that inspect returned");
		}
		try {
			return Response.json(await manager.stopRun(resolved.scope, body.run));
		} catch (error) {
			return serverError("stop-run", error, log);
		}
	});

	// Build-sandbox reuse (trusted builder only): keep a finished build's
	// sandbox running for the next build on the branch instead of resuming it.
	routes.post("/:externalId/build/reuse", async (c: Context) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			launch?: SandboxLaunchOptions;
		}>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved?.trusted) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (!scope.externalId.startsWith(BUILD_SANDBOX_PREFIX)) {
			return badRequest("not a build sandbox");
		}
		try {
			return Response.json({
				reused: await manager.reuseBuild(scope, body.launch),
			});
		} catch (error) {
			return serverError("build/reuse", error, log, true);
		}
	});

	routes.post("/:externalId/build/release", async (c: Context) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved?.trusted) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		if (!scope.externalId.startsWith(BUILD_SANDBOX_PREFIX)) {
			return badRequest("not a build sandbox");
		}
		try {
			await manager.releaseBuild(scope);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("build/release", error, log, true);
		}
	});

	guardable("destroy", { confirmErasure: true }, async (c, guard) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		const resolved = await resolveScope(c, body.scope);
		if (!resolved) {
			return unauthorized(c);
		}
		const { scope } = resolved;
		try {
			const { deletion, erased } = guard
				? await manager.requestDeletion(scope, undefined, {
						confirmErasure: true,
					})
				: await manager.requestDeletion(scope);
			return Response.json({ ok: true, deletion, erased });
		} catch (error) {
			return serverError(
				"destroy",
				error,
				log,
				scope.externalId.startsWith(BUILD_SANDBOX_PREFIX),
			);
		}
	});

	return routes;
}
