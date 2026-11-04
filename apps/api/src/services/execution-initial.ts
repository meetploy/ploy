import { Hono } from "hono";

import { getSandboxAuthToken } from "@/lib/sandbox-service-client.js";

import { parseExecutionJson } from "@meetploy/sandbox-core";
import {
	executionInitialLifecycleCarrierSchema,
	executionInitialLifecycleRequestSchema,
	executionInitialLifecycleResponseSchema,
	EXECUTION_INITIAL_WRAPPER_BYTES,
} from "@meetploy/sandbox-core/initial-lifecycle";

function unavailable(status = 503) {
	return Response.json(
		{ code: "EXECUTION_INITIAL_UNAVAILABLE" },
		{ status, headers: { "Cache-Control": "no-store" } },
	);
}
async function boundedBytes(
	body: ReadableStream<Uint8Array> | null,
	max: number,
	signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!body || signal.aborted) {
		throw Error("EXECUTION_INITIAL_UNAVAILABLE");
	}
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0,
		complete = false;
	const abort = () => {
		void reader.cancel().catch(() => undefined);
	};
	signal.addEventListener("abort", abort, { once: true });
	try {
		if (signal.aborted) {
			throw Error("EXECUTION_INITIAL_UNAVAILABLE");
		}
		for (;;) {
			const next = await reader.read();
			if (signal.aborted) {
				throw Error("EXECUTION_INITIAL_UNAVAILABLE");
			}
			if (next.done) {
				break;
			}
			size += next.value.byteLength;
			if (size > max) {
				throw Error("EXECUTION_INITIAL_UNAVAILABLE");
			}
			chunks.push(next.value);
		}
		const result = new Uint8Array(size);
		let offset = 0;
		for (const chunk of chunks) {
			result.set(chunk, offset);
			offset += chunk.byteLength;
		}
		complete = true;
		return result;
	} finally {
		signal.removeEventListener("abort", abort);
		if (!complete) {
			void reader.cancel().catch(() => undefined);
		}
		chunks.length = 0;
		reader.releaseLock();
	}
}
function relayTarget() {
	const token = getSandboxAuthToken(),
		configured = process.env.SANDBOX_URL?.trim();
	if (!token || !configured) {
		throw Error("EXECUTION_INITIAL_UNAVAILABLE");
	}
	const url = new URL(configured);
	if (
		!["https:", "http:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/"
	) {
		throw Error("EXECUTION_INITIAL_UNAVAILABLE");
	}
	return {
		url: new URL("/v1/sandboxes/_private_execution/initial", url.origin).href,
		token,
	};
}
function publicRequest(bytes: Uint8Array) {
	// Framing only. Private config expectations and current signature/owner checks are Host's job.
	const carrier = executionInitialLifecycleCarrierSchema.parse(
		parseExecutionJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
	);
	return executionInitialLifecycleRequestSchema.parse(carrier.request);
}
async function relay(request: Request): Promise<Response> {
	const enteredWall = Date.now(),
		enteredMono = performance.now();
	let lastWall = enteredWall,
		lastMono = enteredMono,
		absolute = enteredWall + 3000;
	let expired = false,
		settled = false;
	let payload: Uint8Array<ArrayBuffer> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const cancelled = new AbortController();
	let finishDeadline!: (response: Response) => void;
	const deadline = new Promise<Response>((resolve) => {
		finishDeadline = resolve;
	});
	const expire = () => {
		if (settled || expired) {
			return;
		}
		expired = true;
		payload = undefined;
		cancelled.abort();
		finishDeadline(unavailable());
	};
	const check = () => {
		const wall = Date.now(),
			mono = performance.now();
		if (
			expired ||
			cancelled.signal.aborted ||
			!Number.isSafeInteger(wall) ||
			!Number.isFinite(mono) ||
			wall < lastWall ||
			mono < lastMono ||
			wall >= absolute ||
			mono - enteredMono >= absolute - enteredWall
		) {
			throw Error("EXECUTION_INITIAL_UNAVAILABLE");
		}
		lastWall = wall;
		lastMono = mono;
	};
	const arm = (end: number) => {
		if (timer) {
			clearTimeout(timer);
		}
		check();
		absolute = end;
		check();
		const left = Math.min(
			absolute - Date.now(),
			absolute - enteredWall - (performance.now() - enteredMono),
		);
		timer = setTimeout(expire, Math.max(1, Math.ceil(left)));
	};
	request.signal.addEventListener("abort", expire, { once: true });
	if (request.signal.aborted) {
		expire();
	}
	const work = (async () => {
		try {
			check();
			const target = relayTarget();
			arm(absolute);
			payload = await boundedBytes(
				request.body,
				EXECUTION_INITIAL_WRAPPER_BYTES,
				cancelled.signal,
			);
			check();
			const incoming = publicRequest(payload);
			if (Date.now() < incoming.issuedAt) {
				throw Error("EXECUTION_INITIAL_UNAVAILABLE");
			}
			arm(incoming.expiresAt);
			check();
			const response = await fetch(target.url, {
				method: request.method,
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${target.token}`,
				},
				body: payload.buffer,
				redirect: "error",
				signal: cancelled.signal,
			});
			payload = undefined;
			try {
				check();
			} catch {
				// A transport may resolve after cancellation; release its newly acquired body too.
				void response.body?.cancel().catch(() => undefined);
				throw Error("EXECUTION_INITIAL_UNAVAILABLE");
			}
			if (response.status !== 200) {
				void response.body?.cancel().catch(() => undefined);
				return unavailable(
					response.status >= 400 && response.status <= 599
						? response.status
						: 503,
				);
			}
			const bytes = await boundedBytes(response.body, 65536, cancelled.signal);
			check();
			// Reject reflected HTML/private error bodies without logging or resigning any Root reply.
			executionInitialLifecycleResponseSchema.parse(
				parseExecutionJson(
					new TextDecoder("utf-8", { fatal: true }).decode(bytes),
				),
			);
			check();
			return new Response(bytes.buffer, {
				status: 200,
				headers: {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store",
				},
			});
		} catch {
			cancelled.abort();
			return unavailable();
		} finally {
			payload = undefined;
		}
	})();
	try {
		return await Promise.race([work, deadline]);
	} finally {
		settled = true;
		payload = undefined;
		if (timer) {
			clearTimeout(timer);
		}
		request.signal.removeEventListener("abort", expire);
	}
}
/** A fixed bounded relay; no caller permit, transport override or execution grant. */
export function createExecutionInitialGateway() {
	if (arguments.length !== 0) {
		throw Error("EXECUTION_INITIAL_UNAVAILABLE");
	}
	const routes = new Hono();
	routes.use("*", async (context, next) => {
		context.header("Cache-Control", "no-store");
		await next();
	});
	routes.post("/initial", async (context) => {
		try {
			const request = context.req.raw,
				url = new URL(request.url);
			if (
				url.pathname !== "/execution-backends/initial" ||
				url.search ||
				url.hash
			) {
				return unavailable(404);
			}
			return await relay(request);
		} catch {
			return unavailable();
		}
	});
	return routes;
}
