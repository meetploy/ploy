import { randomUUID } from "node:crypto";

import { db, OrganizationStatus, ProjectStatus } from "@meetploy/db";
import { projectLogsOff } from "@meetploy/db/anonymous-rows";
import { decideRequestLogs, logger, requestLogMode } from "@meetploy/logger";
import {
	AIUsageObserver,
	fullHour,
	isPaidPlan,
	verifyAIToken,
} from "@meetploy/shared";

import { appAttribution, setAIAttributionHeaders } from "./ai-attribution.js";
import {
	consumeAIDelegation,
	handleAIDelegation,
	AI_DELEGATED_BODY_LIMIT,
	AI_REQUEST_BODY_LIMIT,
	readAIObject,
} from "./ai-delegation.js";
import { recordAIUsage } from "./ai-usage.js";

import type { AIUsageEvent } from "@meetploy/shared";

// A delegated request may select only its signed top-level model, never a
// second routing dialect. Do not inspect application data or tool schemas.
const DELEGATED_ROUTING_FIELDS = new Set([
	"models",
	"fallback",
	"fallback_models",
	"fallbackModels",
	"fallbacks",
	"routing",
	"routing_config",
	"routingConfig",
	"provider",
	"providers",
	"provider_options",
	"providerOptions",
	"extra_body",
	"extraBody",
]);

// LLM Gateway expands stored prompts (`prompt` objects or `@prompt/...`
// models) from the caller's account. Upstream that account is Ploy's, shared by
// every project, so no Ploy app may reference a stored prompt.
const PROMPT_FIELD_ROUTES = new Set([
	"/run",
	"/v1/chat/completions",
	"/v1/responses",
	"/v1/messages",
]);

function isPromptModel(value: unknown): boolean {
	return (
		typeof value === "string" &&
		value.trim().toLowerCase().startsWith("@prompt/")
	);
}

export function promptReferenceFailure(
	path: string,
	body: Record<string, unknown> | undefined,
	headers: Headers,
): Response | undefined {
	if (
		isPromptModel(headers.get("ai-language-model-id")) ||
		isPromptModel(body?.model) ||
		(body !== undefined &&
			PROMPT_FIELD_ROUTES.has(path) &&
			Object.hasOwn(body, "prompt"))
	) {
		return failure(
			400,
			"Stored prompt references (`prompt` or `@prompt/` models) are not supported by the Ploy AI proxy",
		);
	}
	return undefined;
}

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
	// LLM Gateway source attribution inputs. Ploy sets its own x-source and
	// user-agent and keeps the app's values as x-llmgateway-app-* attribution.
	"x-source",
	"http-referer",
	"x-title",
	"x-openrouter-title",
	"user-agent",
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
			name.startsWith("x-ploy-") ||
			name.startsWith("x-llmgateway-") ||
			[
				"x-tenant-id",
				"x-task-id",
				"x-project-id",
				"x-deployment-id",
				"x-grant-id",
				"x-organization-id",
			].includes(name)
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

/**
 * What still goes on with request logs off: headers that steer the AI call.
 * Any other could name the caller, such as a session or a forwarded address.
 */
const STEERING_HEADER =
	/^(?:content-type|accept|authorization|x-no-(?:fallback|cache)|anthropic-(?:version|beta)|openai-beta|ai-(?!o11y-).+)$/;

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
			"/v1/responses",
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
	// The handler also says "off" while it cannot read the setting.
	const anonymous =
		project !== undefined &&
		(projectLogsOff(project) || requestLogMode() === "off");
	if (project) {
		decideRequestLogs(anonymous ? "off" : "full");
	}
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
	if (path === "/delegate" || path === "/delegate/revoke") {
		return await handleAIDelegation(request, payload, path, anonymous);
	}
	if (
		payload.delegation &&
		(request.method !== "POST" ||
			![
				"/run",
				"/v1/chat/completions",
				"/v1/responses",
				"/v1/messages",
				"/v1/embeddings",
				"/v1/images/generations",
			].includes(path))
	) {
		return failure(403, "AI route is not allowed by delegation");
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

	const headers = buildUpstreamHeaders(request.headers, apiKey);
	// Delegated tenants must not label requests on the app's behalf; Ploy
	// attributes those through the signed tenant, task and grant instead. With
	// request logs off, a label would be stored next to the request it is for.
	const attribution =
		payload.delegation || anonymous
			? { values: {}, dropped: 0 }
			: appAttribution(request.headers);
	if (anonymous) {
		for (const name of [...headers.keys()]) {
			if (!STEERING_HEADER.test(name)) {
				headers.delete(name);
			}
		}
	}
	let body: string | undefined;
	if (request.method === "POST") {
		// Parse every inference body once and forward exactly what was
		// inspected, so Ploy and LLM Gateway can't read it differently.
		const parsed = await readAIObject(
			request,
			payload.delegation ? AI_DELEGATED_BODY_LIMIT : AI_REQUEST_BODY_LIMIT,
		);
		if (parsed instanceof Response) {
			return parsed;
		}
		if (payload.delegation) {
			if (
				typeof parsed.model !== "string" ||
				!payload.delegation.models.includes(parsed.model)
			) {
				return failure(403, "AI model is not allowed by delegation");
			}
			if (
				Object.keys(parsed).some((field) => DELEGATED_ROUTING_FIELDS.has(field))
			) {
				return failure(
					403,
					"AI routing overrides are not allowed by delegation",
				);
			}
			if (headers.has("ai-language-model-id")) {
				return failure(
					403,
					"AI provider model overrides are not allowed by delegation",
				);
			}
		}
		const promptFailure = promptReferenceFailure(path, parsed, headers);
		if (promptFailure) {
			return promptFailure;
		}
		if (path === "/v1/responses") {
			const prepared = prepareResponsesRequest(parsed);
			if (prepared instanceof Response) {
				return prepared;
			}
			body = prepared;
		} else {
			body = JSON.stringify(parsed);
		}
		headers.set("content-type", "application/json");
		headers.delete("content-encoding");
	}

	const delegationFailure = await consumeAIDelegation(payload);
	if (delegationFailure) {
		return delegationFailure;
	}
	const started = Date.now();
	const id = randomUUID();
	const delegation = anonymous
		? {}
		: {
				tenantId: payload.delegation?.tenantId,
				taskId: payload.delegation?.taskId,
				grantId: payload.delegation?.grantId,
			};
	setAIAttributionHeaders(headers, attribution, {
		organizationId: project.organizationId,
		...(anonymous
			? {}
			: {
					projectId: project.id,
					deploymentId: payload.deploymentId,
					...delegation,
					requestId: id,
				}),
	});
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
			createdAt: (anonymous
				? fullHour(started)
				: new Date(started)
			).toISOString(),
			...(anonymous ? { anonymous } : {}),
			organizationId: project.organizationId,
			projectId: project.id,
			deploymentId: payload.deploymentId,
			...delegation,
			route: path,
			method: request.method,
			...(Object.keys(attribution.values).length
				? { attribution: attribution.values }
				: {}),
			...(attribution.dropped
				? { attributionDropped: attribution.dropped }
				: {}),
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
		const init: RequestInit = {
			method: request.method,
			headers,
			body,
			redirect: "manual",
			signal: abort.signal,
		};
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
function prepareResponsesRequest(
	payload: Record<string, unknown>,
): string | Response {
	if (
		(payload.store !== undefined && payload.store !== false) ||
		(payload.background !== undefined && payload.background !== false) ||
		(payload.previous_response_id !== undefined &&
			payload.previous_response_id !== null) ||
		(payload.conversation !== undefined && payload.conversation !== null)
	) {
		return failure(
			400,
			"Only stateless Responses requests are supported: store=false, no background, conversation or previous_response_id",
		);
	}
	// The upstream credential is shared. Do not let callers reference another tenant's stored files/items or hosted tool state.
	const pending: unknown[] = [payload.input];
	while (pending.length) {
		const value = pending.pop();
		if (!value || typeof value !== "object") {
			continue;
		}
		if (Array.isArray(value)) {
			for (const child of value) {
				pending.push(child);
			}
			continue;
		}
		const object = value as Record<string, unknown>;
		if (
			object.type === "item_reference" ||
			"file_id" in object ||
			"file_ids" in object
		) {
			return failure(
				400,
				"Stored input references are not supported by the stateless Responses proxy",
			);
		}
		for (const child of Object.values(object)) {
			pending.push(child);
		}
	}
	if (
		payload.tools !== undefined &&
		(!Array.isArray(payload.tools) ||
			payload.tools.some(
				(tool: unknown) =>
					!tool ||
					typeof tool !== "object" ||
					!["function", "custom"].includes(
						String((tool as Record<string, unknown>).type),
					),
			))
	) {
		return failure(
			400,
			"Only client-executed function/custom tools are supported by the stateless Responses proxy",
		);
	}
	return JSON.stringify({ ...payload, store: false });
}
