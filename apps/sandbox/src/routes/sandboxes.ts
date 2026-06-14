import { Hono } from "hono";

import { logger } from "@meetploy/logger";
import type {
	SandboxExecRequest,
	SandboxFileReadRequest,
	SandboxFileWriteRequest,
	SandboxScope,
} from "@meetploy/shared";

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
} from "../manager.js";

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

sandboxRoutes.post("/launch", async (c) => {
	const body = (await c.req.json()) as {
		scope: SandboxScope;
		launch?: SandboxExecRequest["launch"];
	};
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
sandboxRoutes.post("/resume", async (c) => {
	const body = (await c.req.json()) as { scope: SandboxScope };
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

sandboxRoutes.post("/info", async (c) => {
	const body = (await c.req.json()) as { scope: SandboxScope };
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

sandboxRoutes.post("/sessions", async (c) => {
	const body = (await c.req.json()) as {
		scope: SandboxScope;
		options?: { cwd?: string; env?: Record<string, string> };
	};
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

sandboxRoutes.post("/exec", async (c) => {
	const body = (await c.req.json()) as SandboxExecRequest;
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

sandboxRoutes.post("/exec-stream", async (c) => {
	const body = (await c.req.json()) as SandboxExecRequest;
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

sandboxRoutes.post("/files/write", async (c) => {
	const body = (await c.req.json()) as SandboxFileWriteRequest;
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

sandboxRoutes.post("/files/read", async (c) => {
	const body = (await c.req.json()) as SandboxFileReadRequest;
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

sandboxRoutes.post("/files/delete", async (c) => {
	const body = (await c.req.json()) as SandboxFileReadRequest;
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

sandboxRoutes.post("/files/mkdir", async (c) => {
	const body = (await c.req.json()) as SandboxFileReadRequest & {
		recursive?: boolean;
	};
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

sandboxRoutes.post("/files/list", async (c) => {
	const body = (await c.req.json()) as SandboxFileReadRequest;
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

sandboxRoutes.post("/git-checkout", async (c) => {
	const body = (await c.req.json()) as {
		scope: SandboxScope;
		repoUrl: string;
		options?: Parameters<typeof gitCheckout>[2];
		launch?: SandboxExecRequest["launch"];
		sessionId?: string;
	};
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

sandboxRoutes.post("/env", async (c) => {
	const body = (await c.req.json()) as {
		scope: SandboxScope;
		vars: Record<string, string>;
		sessionId?: string;
	};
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

sandboxRoutes.post("/stop", async (c) => {
	const body = (await c.req.json()) as { scope: SandboxScope };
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

sandboxRoutes.post("/destroy", async (c) => {
	const body = (await c.req.json()) as { scope: SandboxScope };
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
