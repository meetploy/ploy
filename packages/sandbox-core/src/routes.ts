import { Hono } from "hono";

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

function badRequest(message: string) {
	return Response.json({ error: message }, { status: 400 });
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
		if (!hasScope(body.scope)) {
			return badRequest("scope is required");
		}
		try {
			return Response.json(await manager.launch(body.scope, body.launch));
		} catch (error) {
			return serverError("launch", error);
		}
	});

	routes.post("/:externalId/resume", async (c) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		if (!hasScope(body.scope)) {
			return badRequest("scope is required");
		}
		try {
			return Response.json(await manager.launch(body.scope));
		} catch (error) {
			return serverError("resume", error);
		}
	});

	routes.post("/:externalId/info", async (c) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		if (!hasScope(body.scope)) {
			return badRequest("scope is required");
		}
		try {
			return Response.json({ sandbox: await manager.info(body.scope) });
		} catch (error) {
			return serverError("info", error);
		}
	});

	routes.post("/:externalId/sessions", async (c) => {
		const body = await c.req.json<{
			scope: SandboxScope;
			options?: { cwd?: string; env?: Record<string, string> };
		}>();
		if (!hasScope(body.scope)) {
			return badRequest("scope is required");
		}
		try {
			return Response.json(
				await manager.createSession(body.scope, body.options),
			);
		} catch (error) {
			return serverError("sessions", error);
		}
	});

	routes.post("/:externalId/exec", async (c) => {
		const body = await c.req.json<SandboxExecRequest>();
		if (!hasScope(body.scope) || typeof body.command !== "string") {
			return badRequest("scope and command are required");
		}
		try {
			return Response.json(
				await manager.exec(
					body.scope,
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
		if (!hasScope(body.scope) || typeof body.command !== "string") {
			return badRequest("scope and command are required");
		}
		try {
			const stream = await manager.execStream(
				body.scope,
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
		if (
			!hasScope(body.scope) ||
			typeof body.path !== "string" ||
			typeof body.content !== "string"
		) {
			return badRequest("scope, path and content are required");
		}
		try {
			await manager.writeFile(
				body.scope,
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
		if (!hasScope(body.scope) || typeof body.path !== "string") {
			return badRequest("scope and path are required");
		}
		try {
			return Response.json(
				await manager.readFile(body.scope, body.path, body.sessionId),
			);
		} catch (error) {
			return serverError("files/read", error);
		}
	});

	routes.post("/:externalId/files/delete", async (c) => {
		const body = await c.req.json<SandboxFileReadRequest>();
		if (!hasScope(body.scope) || typeof body.path !== "string") {
			return badRequest("scope and path are required");
		}
		try {
			await manager.deleteFile(body.scope, body.path, body.sessionId);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("files/delete", error);
		}
	});

	routes.post("/:externalId/files/mkdir", async (c) => {
		const body = await c.req.json<
			SandboxFileReadRequest & { recursive?: boolean }
		>();
		if (!hasScope(body.scope) || typeof body.path !== "string") {
			return badRequest("scope and path are required");
		}
		try {
			await manager.mkdir(
				body.scope,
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
		if (!hasScope(body.scope) || typeof body.path !== "string") {
			return badRequest("scope and path are required");
		}
		try {
			const entries = await manager.listFiles(
				body.scope,
				body.path,
				body.sessionId,
			);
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
		if (!hasScope(body.scope) || typeof body.repoUrl !== "string") {
			return badRequest("scope and repoUrl are required");
		}
		try {
			await manager.gitCheckout(
				body.scope,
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
		if (!hasScope(body.scope) || typeof body.vars !== "object") {
			return badRequest("scope and vars are required");
		}
		try {
			await manager.setEnvVars(body.scope, body.vars, body.sessionId);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("env", error);
		}
	});

	routes.post("/:externalId/stop", async (c) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		if (!hasScope(body.scope)) {
			return badRequest("scope is required");
		}
		try {
			await manager.stop(body.scope);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("stop", error);
		}
	});

	routes.post("/:externalId/destroy", async (c) => {
		const body = await c.req.json<{ scope: SandboxScope }>();
		if (!hasScope(body.scope)) {
			return badRequest("scope is required");
		}
		try {
			await manager.destroy(body.scope);
			return Response.json({ ok: true });
		} catch (error) {
			return serverError("destroy", error);
		}
	});

	return routes;
}
