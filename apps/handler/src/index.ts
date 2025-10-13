import {
	trace,
	SpanKind,
	SpanStatusCode,
	context,
	propagation,
} from "@opentelemetry/api";

import { loadModulesFromFiles, MIME_TYPES } from "@/load.js";

import { logger } from "@ploy/logger/workerd";

import type { Attributes, Span } from "@opentelemetry/api";

interface Env {
	files: {
		fetch: (url: string, init?: RequestInit) => Promise<Response>;
	};
	loader: {
		get: (id: string, factory: () => Promise<WorkerConfig>) => Worker;
	};
}

interface WorkerConfig {
	compatibilityDate: string;
	compatibilityFlags: string[];
	mainModule: string;
	modules: Record<string, { js?: string; cjs?: string }>;
	env: Record<string, unknown>;
	globalOutbound: null;
}

interface Worker {
	getEntrypoint: () => {
		fetch: (request: Request) => Promise<Response>;
	};
}

// noinspection JSUnusedGlobalSymbols
export default {
	async fetch(event: Request, env: Env, _ctx: unknown): Promise<Response> {
		const url = new URL(event.url);
		const pathname = url.pathname;
		const hostname = url.host;
		const method = event.method;

		// Extract trace context from incoming headers
		const headers: Record<string, string> = {};
		event.headers.forEach((value, key) => {
			headers[key.toLowerCase()] = value;
		});

		// Extract trace context using OpenTelemetry propagation
		const parentContext = propagation.extract(context.active(), headers);

		// Create tracer and start span
		const tracer = trace.getTracer("ploy-handler");
		const spanName = `${method} ${pathname}`;

		const attributes: Attributes = {
			"http.method": method,
			"http.url": url.toString(),
			"http.route": pathname,
			"http.host": hostname,
			"http.user_agent": event.headers.get("user-agent") || "",
		};

		return await tracer.startActiveSpan(
			spanName,
			{
				kind: SpanKind.SERVER,
				attributes,
			},
			parentContext,
			async (span) => {
				try {
					return await handleRequest(event, env, url, pathname, hostname, span);
				} catch (error) {
					span.recordException(
						error instanceof Error ? error : new Error(String(error)),
					);
					span.setStatus({
						code: SpanStatusCode.ERROR,
						message: error instanceof Error ? error.message : String(error),
					});
					logger.error(
						"Request failed",
						error instanceof Error ? error : { error: String(error) },
					);
					throw error;
				} finally {
					span.end();
				}
			},
		);
	},
};

async function handleRequest(
	event: Request,
	env: Env,
	url: URL,
	pathname: string,
	hostname: string,
	span: Span,
): Promise<Response> {
	logger.info("request", { url: url.toString() });

	if (hostname.startsWith("10.")) {
		if (pathname === "/") {
			logger.info("root request, returning OK");
			return addTraceHeaders(new Response("OK"), span);
		}
		logger.warn("unknown request, returning 404");
		return addTraceHeaders(new Response("Not Found", { status: 404 }), span);
	}

	logger.info("routing...");

	const apiUrl = process.env.API_URL || "http://localhost:4002";
	const fsBaseDir = process.env.FS_DIR || "/tmp/ploy/fs";
	const fullUrl = `https://${hostname}`;
	let resolveResponse: Response;

	let resp: {
		projectId?: string;
		deploymentId?: string;
	} = {};

	try {
		resolveResponse = await fetch(
			`${apiUrl}/deployments/resolve?url=${encodeURIComponent(fullUrl)}`,
		);

		if (!resolveResponse.ok) {
			logger.warn("Deployment not found, returning 404", { url: fullUrl });
			return addTraceHeaders(
				new Response("Deployment not found", { status: 404 }),
				span,
			);
		}
		resp = await resolveResponse.json();
	} catch (error) {
		logger.warn("Failed to resolve deployment, returning 500", {
			url: fullUrl,
			error,
		});
		return addTraceHeaders(
			new Response(`Failed to resolve deployment: ${error}`, {
				status: 500,
			}),
			span,
		);
	}

	const { projectId, deploymentId } = resp;
	let id = `d-${projectId}-${deploymentId}`;
	const fsDir = `${fsBaseDir}/${projectId}/${deploymentId}/`;

	const hasExtension = pathname.includes(".") && !pathname.endsWith("/");

	if (env.files && (pathname.startsWith("/_next/") || hasExtension)) {
		logger.info("routing to files", { pathname });
		const content = await env.files.fetch(
			"http://dummy" + fsDir + "assets" + pathname,
			{
				method: event.method,
			},
		);

		if (content.ok) {
			const ext = pathname.substring(pathname.lastIndexOf("."));
			const contentType = MIME_TYPES[ext] || "application/octet-stream";

			const headers = new Headers(content.headers);
			headers.set("Content-Type", contentType);

			logger.debug("Returning file content", { contentType });

			const response = new Response(content.body, {
				status: content.status,
				headers,
			});
			return addTraceHeaders(response, span);
		}
	}

	let worker = env.loader.get(id, async () => {
		logger.info("fetching worker", { id });
		const modules = await loadModulesFromFiles(
			env.files,
			fsDir,
			// "sites/",
		);

		logger.info("Total modules loaded", {
			count: Object.keys(modules).length,
		});
		logger.debug("Module paths", { paths: Object.keys(modules) });

		modules["entrypoint.js"] = {
			js: `
					import { createRequire as topLevelCreateRequire } from "module";
					globalThis.require = topLevelCreateRequire("/Users/steebchen/projects/ploy/ploy");
					const originalConsoleLog = console.log;
					console.log = (...args) => { originalConsoleLog({__log_source:"${projectId}",...args}); };
					import worker from '.${fsDir}worker.js';
					export default {
						fetch: worker.fetch,
					}`,
		};

		return {
			compatibilityDate: "2025-09-15",
			compatibilityFlags: [
				"nodejs_compat",
				"nodejs_als",
				"enable_nodejs_http_modules",
				"enable_nodejs_fs_module",
				"enable_nodejs_vm_module",
				"enable_nodejs_process_v2",
				"enable_nodejs_tty_module",
				"experimental",
			],

			allowExperimental: true,
			mainModule: "entrypoint.js",

			modules,

			env: {
				SOME_ENV_VAR: 123,
			},

			globalOutbound: null,
		};
	});

	logger.info("routing to worker", { pathname });
	let defaultEntrypoint = worker.getEntrypoint();
	const response = await defaultEntrypoint.fetch(event);

	// Set span status based on response
	const status = response.status;
	span.setAttributes({
		"http.status_code": status,
	});

	if (status >= 500) {
		span.setStatus({
			code: SpanStatusCode.ERROR,
			message: "Internal Server Error",
		});
	} else if (status < 400) {
		span.setStatus({ code: SpanStatusCode.OK });
	}

	return addTraceHeaders(response, span);
}

function addTraceHeaders(response: Response, span: Span): Response {
	const spanContext = span.spanContext();

	// Create new headers with trace information
	const headers = new Headers(response.headers);
	headers.set("x-trace-id", spanContext.traceId);

	// Add X-Cloud-Trace-Context header for Google Cloud compatibility
	const traceFlags = spanContext.traceFlags || 0;
	const samplingFlag = traceFlags & 1 ? 1 : 0;
	headers.set(
		"x-cloud-trace-context",
		`${spanContext.traceId}/${BigInt(`0x${spanContext.spanId}`).toString(10)};o=${samplingFlag}`,
	);

	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
