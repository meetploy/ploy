import { Hono } from "hono";

import { verifySandboxToken } from "@meetploy/shared";

import { defaultLogger } from "./log.js";

import type { SandboxManager } from "./manager.js";
import type {
	GitCheckoutOptions,
	SandboxExecRequest,
	SandboxFileReadRequest,
	SandboxFileWriteRequest,
	SandboxLaunchOptions,
	SandboxScope,
} from "@meetploy/shared";
import type { Context } from "hono";

function badRequest(message: string) {
	return Response.json({ error: message }, { status: 400 });
}

function unauthorized() {
	return Response.json(
		{ error: "Unauthorized sandbox request" },
		{ status: 401 },
	);
}

function serverError(action: string, error: unknown) {
	const message = error instanceof Error ? error.message : String(error);
	defaultLogger.error(`Sandbox ${action} failed`, { error: message });
	return Response.json({ error: message }, { status: 500 });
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

/**
 * Resolve the trusted scope for a request. In production the caller MUST present
 * a valid signed scope token (Authorization: Bearer); the org/project/deployment
 * are taken from it — not the request body — so a worker can't forge another
 * tenant's scope. The binding name comes from the body and the external id from
 * the URL, both scoped under the verified project. Without a token, the body
 * scope is trusted only outside production (the single-tenant emulator).
 */
async function resolveScope(
	c: Context,
	bodyScope: unknown,
): Promise<SandboxScope | null> {
	const auth = c.req.header("Authorization");
	const token = auth?.startsWith("Bearer ")
		? auth.slice("Bearer ".length).trim()
		: undefined;

	if (token) {
		const payload = await verifySandboxToken(token);
		if (!payload) {
			return null;
		}
		const s = (bodyScope ?? {}) as Record<string, unknown>;
		return {
			organizationId: payload.organizationId,
			projectId: payload.projectId,
			deploymentId: payload.deploymentId,
			bindingName:
				typeof s.bindingName === "string" ? s.bindingName : "Sandbox",
			externalId: c.req.param("externalId") ?? "",
		};
	}

	if (process.env.NODE_ENV === "production") {
		return null;
	}
	return hasScope(bodyScope) ? bodyScope : null;
}

/**
 * HTTP routes for a sandbox manager, mounted at `/v1/sandboxes`. Used by both
 * the control plane (apps/sandbox) and the emulator's mock server.
 */
export function createSandboxRoutes(manager: SandboxManager): Hono {
	const routes = new Hono();

	// Given candidate sandbox ids, return the subset with a command in flight.
	// Used by the management API to show a true active/idle state.
	routes.post("/active", async (c) => {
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

	routes.post("/:externalId/launch", async (c) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			launch?: SandboxLaunchOptions;
		}>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		try {
			return Response.json(await manager.launch(scope, body.launch));
		} catch (error) {
			return serverError("launch", error);
		}
	});

	routes.post("/:externalId/resume", async (c) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		try {
			return Response.json(await manager.launch(scope));
		} catch (error) {
			return serverError("resume", error);
		}
	});

	routes.post("/:externalId/info", async (c) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		try {
			return Response.json({ sandbox: await manager.info(scope) });
		} catch (error) {
			return serverError("info", error);
		}
	});

	routes.post("/:externalId/sessions", async (c) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			options?: { cwd?: string; env?: Record<string, string> };
		}>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		try {
			return Response.json(await manager.createSession(scope, body.options));
		} catch (error) {
			return serverError("sessions", error);
		}
	});

	routes.post("/:externalId/exec", async (c) => {
		const body = await c.req.json<SandboxExecRequest>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		if (typeof body.command !== "string") {
			return badRequest("command is required");
		}
		try {
			return Response.json(
				await manager.exec(
					scope,
					body.command,
					body.options,
					body.launch,
					body.sessionId,
				),
			);
		} catch (error) {
			return serverError("exec", error);
		}
	});

	routes.post("/:externalId/exec-stream", async (c) => {
		const body = await c.req.json<SandboxExecRequest>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		if (typeof body.command !== "string") {
			return badRequest("command is required");
		}
		try {
			const stream = await manager.execStream(
				scope,
				body.command,
				body.options,
				body.launch,
				body.sessionId,
			);
			return new Response(stream, {
				headers: { "Content-Type": "application/octet-stream" },
			});
		} catch (error) {
			return serverError("exec-stream", error);
		}
	});

	routes.post("/:externalId/files/write", async (c) => {
		const body = await c.req.json<SandboxFileWriteRequest>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		if (typeof body.path !== "string" || typeof body.content !== "string") {
			return badRequest("path and content are required");
		}
		try {
			await manager.writeFile(
				scope,
				body.path,
				body.content,
				body.launch,
				body.sessionId,
			);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("files/write", error);
		}
	});

	routes.post("/:externalId/files/read", async (c) => {
		const body = await c.req.json<SandboxFileReadRequest>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		if (typeof body.path !== "string") {
			return badRequest("path is required");
		}
		try {
			return Response.json(
				await manager.readFile(scope, body.path, body.sessionId),
			);
		} catch (error) {
			return serverError("files/read", error);
		}
	});

	routes.post("/:externalId/files/delete", async (c) => {
		const body = await c.req.json<SandboxFileReadRequest>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		if (typeof body.path !== "string") {
			return badRequest("path is required");
		}
		try {
			await manager.deleteFile(scope, body.path, body.sessionId);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("files/delete", error);
		}
	});

	routes.post("/:externalId/files/mkdir", async (c) => {
		const body = await c.req.json<
			SandboxFileReadRequest & { recursive?: boolean }
		>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		if (typeof body.path !== "string") {
			return badRequest("path is required");
		}
		try {
			await manager.mkdir(
				scope,
				body.path,
				{ recursive: body.recursive },
				body.sessionId,
			);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("files/mkdir", error);
		}
	});

	routes.post("/:externalId/files/list", async (c) => {
		const body = await c.req.json<SandboxFileReadRequest>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		if (typeof body.path !== "string") {
			return badRequest("path is required");
		}
		try {
			const entries = await manager.listFiles(scope, body.path, body.sessionId);
			return Response.json({ entries });
		} catch (error) {
			return serverError("files/list", error);
		}
	});

	routes.post("/:externalId/git-checkout", async (c) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			repoUrl: string;
			options?: GitCheckoutOptions;
			launch?: SandboxLaunchOptions;
			sessionId?: string;
		}>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		if (typeof body.repoUrl !== "string") {
			return badRequest("repoUrl is required");
		}
		try {
			await manager.gitCheckout(
				scope,
				body.repoUrl,
				body.options,
				body.launch,
				body.sessionId,
			);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("git-checkout", error);
		}
	});

	routes.post("/:externalId/env", async (c) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			vars: Record<string, string>;
			sessionId?: string;
		}>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		if (typeof body.vars !== "object") {
			return badRequest("vars are required");
		}
		try {
			await manager.setEnvVars(scope, body.vars, body.sessionId);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("env", error);
		}
	});

	routes.post("/:externalId/stop", async (c) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		try {
			await manager.stop(scope);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("stop", error);
		}
	});

	routes.post("/:externalId/destroy", async (c) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		const scope = await resolveScope(c, body.scope);
		if (!scope) {
			return unauthorized();
		}
		try {
			await manager.destroy(scope);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("destroy", error);
		}
	});

	return routes;
}
