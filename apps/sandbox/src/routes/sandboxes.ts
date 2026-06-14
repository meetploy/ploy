import { Hono } from "hono";

import {
	createSession,
	deleteFile,
	destroy,
	exec,
	execStream,
	gitCheckout,
	info,
	launch,
	listFiles,
	mkdir,
	readFile,
	setEnvVars,
	stop,
	writeFile,
} from "@/manager.js";

import { logger } from "@meetploy/logger";

import type {
	GitCheckoutOptions,
	SandboxExecRequest,
	SandboxFileReadRequest,
	SandboxFileWriteRequest,
	SandboxLaunchOptions,
	SandboxScope,
} from "@meetploy/shared";

export const sandboxRoutes = new Hono();

function badRequest(message: string) {
	return Response.json({ error: message }, { status: 400 });
}

function serverError(action: string, error: unknown) {
	const message = error instanceof Error ? error.message : String(error);
	logger.error(`Sandbox ${action} failed`, { error: message });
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

sandboxRoutes.post("/:externalId/launch", async (c) => {
	const body = await c.req.json<{
		scope: SandboxScope;
		launch?: SandboxLaunchOptions;
	}>();
	if (!hasScope(body.scope)) {
		return badRequest("scope is required");
	}
	try {
		const result = await launch(body.scope, body.launch);
		return Response.json(result);
	} catch (error) {
		return serverError("launch", error);
	}
});

// Resume is launch on an existing (stopped/sleeping) sandbox.
sandboxRoutes.post("/:externalId/resume", async (c) => {
	const body = await c.req.json<{ scope: SandboxScope }>();
	if (!hasScope(body.scope)) {
		return badRequest("scope is required");
	}
	try {
		const result = await launch(body.scope);
		return Response.json(result);
	} catch (error) {
		return serverError("resume", error);
	}
});

sandboxRoutes.post("/:externalId/info", async (c) => {
	const body = await c.req.json<{ scope: SandboxScope }>();
	if (!hasScope(body.scope)) {
		return badRequest("scope is required");
	}
	try {
		const result = await info(body.scope);
		return Response.json({ sandbox: result });
	} catch (error) {
		return serverError("info", error);
	}
});

sandboxRoutes.post("/:externalId/sessions", async (c) => {
	const body = await c.req.json<{
		scope: SandboxScope;
		options?: { cwd?: string; env?: Record<string, string> };
	}>();
	if (!hasScope(body.scope)) {
		return badRequest("scope is required");
	}
	try {
		const result = await createSession(body.scope, body.options);
		return Response.json(result);
	} catch (error) {
		return serverError("sessions", error);
	}
});

sandboxRoutes.post("/:externalId/exec", async (c) => {
	const body = await c.req.json<SandboxExecRequest>();
	if (!hasScope(body.scope) || typeof body.command !== "string") {
		return badRequest("scope and command are required");
	}
	try {
		const result = await exec(
			body.scope,
			body.command,
			body.options,
			body.launch,
			body.sessionId,
		);
		return Response.json(result);
	} catch (error) {
		return serverError("exec", error);
	}
});

sandboxRoutes.post("/:externalId/exec-stream", async (c) => {
	const body = await c.req.json<SandboxExecRequest>();
	if (!hasScope(body.scope) || typeof body.command !== "string") {
		return badRequest("scope and command are required");
	}
	try {
		const stream = await execStream(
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

sandboxRoutes.post("/:externalId/files/write", async (c) => {
	const body = await c.req.json<SandboxFileWriteRequest>();
	if (
		!hasScope(body.scope) ||
		typeof body.path !== "string" ||
		typeof body.content !== "string"
	) {
		return badRequest("scope, path and content are required");
	}
	try {
		await writeFile(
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

sandboxRoutes.post("/:externalId/files/read", async (c) => {
	const body = await c.req.json<SandboxFileReadRequest>();
	if (!hasScope(body.scope) || typeof body.path !== "string") {
		return badRequest("scope and path are required");
	}
	try {
		const result = await readFile(body.scope, body.path, body.sessionId);
		return Response.json(result);
	} catch (error) {
		return serverError("files/read", error);
	}
});

sandboxRoutes.post("/:externalId/files/delete", async (c) => {
	const body = await c.req.json<SandboxFileReadRequest>();
	if (!hasScope(body.scope) || typeof body.path !== "string") {
		return badRequest("scope and path are required");
	}
	try {
		await deleteFile(body.scope, body.path, body.sessionId);
		return Response.json({ ok: true });
	} catch (error) {
		return serverError("files/delete", error);
	}
});

sandboxRoutes.post("/:externalId/files/mkdir", async (c) => {
	const body = await c.req.json<
		SandboxFileReadRequest & { recursive?: boolean }
	>();
	if (!hasScope(body.scope) || typeof body.path !== "string") {
		return badRequest("scope and path are required");
	}
	try {
		await mkdir(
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

sandboxRoutes.post("/:externalId/files/list", async (c) => {
	const body = await c.req.json<SandboxFileReadRequest>();
	if (!hasScope(body.scope) || typeof body.path !== "string") {
		return badRequest("scope and path are required");
	}
	try {
		const entries = await listFiles(body.scope, body.path, body.sessionId);
		return Response.json({ entries });
	} catch (error) {
		return serverError("files/list", error);
	}
});

sandboxRoutes.post("/:externalId/git-checkout", async (c) => {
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
		await gitCheckout(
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

sandboxRoutes.post("/:externalId/env", async (c) => {
	const body = await c.req.json<{
		scope: SandboxScope;
		vars: Record<string, string>;
		sessionId?: string;
	}>();
	if (!hasScope(body.scope) || typeof body.vars !== "object") {
		return badRequest("scope and vars are required");
	}
	try {
		await setEnvVars(body.scope, body.vars, body.sessionId);
		return Response.json({ ok: true });
	} catch (error) {
		return serverError("env", error);
	}
});

sandboxRoutes.post("/:externalId/stop", async (c) => {
	const body = await c.req.json<{ scope: SandboxScope }>();
	if (!hasScope(body.scope)) {
		return badRequest("scope is required");
	}
	try {
		await stop(body.scope);
		return Response.json({ ok: true });
	} catch (error) {
		return serverError("stop", error);
	}
});

sandboxRoutes.post("/:externalId/destroy", async (c) => {
	const body = await c.req.json<{ scope: SandboxScope }>();
	if (!hasScope(body.scope)) {
		return badRequest("scope is required");
	}
	try {
		await destroy(body.scope);
		return Response.json({ ok: true });
	} catch (error) {
		return serverError("destroy", error);
	}
});
