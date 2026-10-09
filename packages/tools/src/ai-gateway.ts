import { randomUUID } from "node:crypto";

import { db, OrganizationStatus, ProjectStatus } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { AIUsageObserver, isPaidPlan, verifyAIToken } from "@meetploy/shared";

import { recordAIUsage } from "./ai-usage.js";

import type { AIUsageEvent } from "@meetploy/shared";

const HOP_HEADERS = [
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
];
const REQUEST_HEADERS = new Set([
	...HOP_HEADERS,
	"authorization",
	"x-api-key",
	"host",
	"content-length",
	"cookie",
	"accept-encoding",
	"forwarded",
	"x-real-ip",
]);

export function buildUpstreamHeaders(
	incoming: Headers,
	apiKey: string,
): Headers {
	const nominated = new Set(
		(incoming.get("connection") ?? "")
			.toLowerCase()
			.split(",")
			.map((name) => name.trim()),
	);
	const headers = new Headers();
	for (const [name, value] of incoming) {
		if (
			REQUEST_HEADERS.has(name) ||
			nominated.has(name) ||
			name.startsWith("cf-") ||
			name.startsWith("x-forwarded-") ||
			name.startsWith("x-ploy-")
		) {
			continue;
		}
		headers.set(name, value);
	}
	headers.set("authorization", `Bearer ${apiKey}`);
	if (!headers.has("content-type")) {
		headers.set("content-type", "application/json");
	}
	return headers;
}

function responseHeaders(incoming: Headers): Headers {
	const headers = new Headers(incoming);
	for (const name of (incoming.get("connection") ?? "").split(",")) {
		if (name.trim()) {
			headers.delete(name.trim());
		}
	}
	for (const name of [
		...HOP_HEADERS,
		"set-cookie",
		"authorization",
		"x-api-key",
		"content-length",
		"content-encoding",
		"location",
	]) {
		headers.delete(name);
	}
	return headers;
}

function routeAllowed(path: string, method: string): boolean {
	if (method === "GET") {
		return path === "/v1/models" || /^\/v[134]\/ai\/config$/.test(path);
	}
	return (
		method === "POST" &&
		([
			"/run",
			"/v1/chat/completions",
			"/v1/messages",
			"/v1/embeddings",
			"/v1/images/generations",
		].includes(path) ||
			/^\/v[134]\/ai\/language-model$/.test(path))
	);
}

function failure(status: number, message: string): Response {
	return Response.json({ error: true, status, message }, { status });
}

export async function proxyAIRequest(
	request: Request,
	onAuthorizedScope?: (organizationId: string) => void,
): Promise<Response> {
	const url = new URL(request.url);
	const queryToken = url.searchParams.get("token");
	url.searchParams.delete("token");
	const path = url.pathname.replace(/^\/ai(?=\/|$)/, "");
	const bearer = /^Bearer\s+(.+)$/i
		.exec(request.headers.get("authorization") ?? "")?.[1]
		.trim();
	const token =
		bearer ??
		request.headers.get("x-api-key")?.trim() ??
		(process.env.NODE_ENV === "development" ? queryToken : null);
	if (!token) {
		return failure(401, "Missing AI token");
	}
	if (
		process.env.NODE_ENV === "production" &&
		!process.env.PLOY_AI_TOKEN_SECRET
	) {
		return failure(503, "AI token verification is not configured");
	}
	const payload = await verifyAIToken(token);
	if (!payload) {
		return failure(401, "Invalid or expired token");
	}

	const project = await db.query.project.findFirst({
		where: { id: payload.projectId },
		with: { organization: true },
	});
	if (
		!project ||
		project.status === ProjectStatus.DELETED ||
		!project.organization ||
		project.organization.status === OrganizationStatus.DELETED
	) {
		return failure(404, "Project not found");
	}
	onAuthorizedScope?.(project.organizationId);
	if (!project.ai) {
		return failure(403, "AI is not enabled for this project");
	}
	if (!isPaidPlan(project.organization.plan)) {
		return Response.json(
			{
				error: "Pro plan required",
				message:
					"AI service requires a Pro plan. Please upgrade to use this feature.",
			},
			{ status: 403 },
		);
	}
	if (payload.deploymentId !== undefined) {
		const deployment = await db.query.deployment.findFirst({
			where: { id: payload.deploymentId, projectId: project.id },
			columns: { id: true },
		});
		if (!deployment) {
			return failure(403, "Invalid AI deployment attribution");
		}
	}
	if (!routeAllowed(path, request.method)) {
		logger.warn("AI route rejected", { projectId: project.id });
		return failure(404, "AI endpoint not available");
	}
	const apiKey = process.env.LLM_GATEWAY_API_KEY?.trim();
	if (!apiKey) {
		return failure(503, "AI service not configured");
	}
	let target: URL;
	try {
		const base = new URL(
			process.env.LLM_GATEWAY_BASE_URL ?? "https://api.llmgateway.io",
		);
		if (
			!["http:", "https:"].includes(base.protocol) ||
			base.username ||
			base.password
		) {
			return failure(503, "AI service not configured");
		}
		target = new URL(
			path === "/run" ? "/v1/chat/completions" : path,
			base.origin,
		);
		target.search = url.search;
	} catch {
		return failure(503, "AI service not configured");
	}

	let body: BodyInit | undefined =
		request.method === "POST" ? (request.body ?? undefined) : undefined;
	const headers = buildUpstreamHeaders(request.headers, apiKey);
	if (path === "/run") {
		let parsed: unknown;
		try {
			parsed = await request.json();
		} catch {
			return failure(400, "AI.run() requests must use a JSON object body");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return failure(400, "AI.run() requests must use a JSON object body");
		}
		body = JSON.stringify(parsed);
		headers.set("content-type", "application/json");
	}

	const started = Date.now();
	const id = randomUUID();
	const abort = new AbortController();
	let observer = new AIUsageObserver("");
	let status = 502;
	let finalized: Promise<void> | undefined;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined = undefined;
	const finalize = (outcome: AIUsageEvent["outcome"]): Promise<void> => {
		if (finalized) {
			return finalized;
		}
		request.signal.removeEventListener("abort", onAbort);
		finalized = recordAIUsage({
			id,
			createdAt: new Date(started).toISOString(),
			organizationId: project.organizationId,
			projectId: project.id,
			deploymentId: payload.deploymentId,
			route: path,
			method: request.method,
			status,
			durationMs: Date.now() - started,
			...observer.usage,
			outcome,
			meteringOutcome: observer.parserFailed
				? "parser_error"
				: observer.usage.cost === null
					? "unknown_cost"
					: "priced",
			finalUsageMissing: !observer.finalUsageReceived,
		});
		return finalized;
	};
	const onAbort = (): void => {
		abort.abort();
		void reader?.cancel().catch(() => undefined);
		void finalize("cancelled");
	};
	request.signal.addEventListener("abort", onAbort, { once: true });
	if (request.signal.aborted) {
		onAbort();
		return failure(499, "AI request cancelled");
	}
	let response: Response;
	try {
		const init: RequestInit & { duplex?: "half" } = {
			method: request.method,
			headers,
			body,
			redirect: "manual",
			signal: abort.signal,
		};
		if (body instanceof ReadableStream) {
			init.duplex = "half";
		}
		response = await fetch(target, init);
	} catch {
		await finalize(abort.signal.aborted ? "cancelled" : "upstream_error");
		return failure(
			abort.signal.aborted ? 499 : 502,
			abort.signal.aborted
				? "AI request cancelled"
				: "AI upstream request failed",
		);
	}
	if (abort.signal.aborted) {
		await response.body?.cancel();
		return failure(499, "AI request cancelled");
	}
	status = response.status;
	observer = new AIUsageObserver(response.headers.get("content-type") ?? "");
	if (response.status >= 300 && response.status < 400) {
		await response.body?.cancel();
		await finalize("upstream_error");
		return failure(502, "AI upstream request failed");
	}
	if (!response.body) {
		await finalize(response.ok ? "completed" : "upstream_error");
		return new Response(null, {
			status,
			headers: responseHeaders(response.headers),
		});
	}
	reader = response.body.getReader();
	const upstreamReader = reader;
	const stream = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					const { done, value } = await upstreamReader.read();
					if (done) {
						if (response.ok && !abort.signal.aborted) {
							observer.finish();
						}
						await finalize(
							abort.signal.aborted
								? "cancelled"
								: !response.ok || observer.upstreamFailed
									? "upstream_error"
									: "completed",
						);
						controller.close();
						return;
					}
					if (response.ok) {
						observer.push(value);
					}
					controller.enqueue(value);
				} catch {
					await finalize(abort.signal.aborted ? "cancelled" : "upstream_error");
					controller.error(new Error("AI upstream response interrupted"));
				}
			},
			async cancel() {
				abort.abort();
				await finalize("cancelled");
				await upstreamReader.cancel().catch(() => undefined);
			},
		},
		{ highWaterMark: 0 },
	);
	return new Response(stream, {
		status,
		statusText: response.statusText,
		headers: responseHeaders(response.headers),
	});
}
