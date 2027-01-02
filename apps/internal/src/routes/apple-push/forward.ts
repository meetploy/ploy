import { createHash } from "node:crypto";
import {
	type ClientHttp2Session,
	connect as connectHttp2,
	constants,
	type IncomingHttpHeaders,
	type OutgoingHttpHeaders,
} from "node:http2";
import { connect as connectTls } from "node:tls";

import { logger } from "@meetploy/logger";
import { APPLE_PUSH_PATH_HEADER } from "@meetploy/shared";

import type { Socket } from "node:net";

// Apple accepts 4 KB (5 KB for VoIP) and answers 413 itself above that.
const MAX_BODY_BYTES = 64 * 1024;
// Below the 10 seconds a caller commonly waits, so it still gets our 504.
const REQUEST_TIMEOUT_MS = 9_000;
const SESSION_IDLE_MS = 60_000;
const MAX_SESSIONS = 256;
const MAX_IN_FLIGHT = 512;

/** Connection-level HTTP/1.1 headers, which HTTP/2 forbids, and our own. */
const DROPPED_HEADERS = new Set([
	"connection",
	"content-length",
	"expect",
	"host",
	"http2-settings",
	"keep-alive",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	APPLE_PUSH_PATH_HEADER,
]);

interface PooledSession {
	session: ClientHttp2Session;
	/** Held because destroying a session does not end a stuck socket. */
	socket: Socket;
	/** Settles once Apple's settings, and so its stream limit, are known. */
	ready: Promise<void>;
	active: number;
	/** Takes no new requests and is destroyed once the last one ends. */
	retired: boolean;
}

export interface ApplePushForwarderOptions {
	connect?: (origin: string) => Socket;
	timeoutMs?: number;
	maxSessions?: number;
	maxInFlight?: number;
}

class OverloadedError extends Error {}

/**
 * Ploy's own failures carry no `reason`, Apple's field, and never use 403, so
 * callers cannot mistake them for Apple rejecting a key or device.
 */
function failure(status: 400 | 413 | 502 | 503 | 504, error: string): Response {
	return Response.json({ error }, { status });
}

async function readBody(
	request: Request,
	signal: AbortSignal,
): Promise<Buffer | null> {
	if (!request.body) {
		return Buffer.alloc(0);
	}
	const reader = request.body.getReader();
	const cancel = () => {
		reader.cancel().catch(() => undefined);
	};
	signal.addEventListener("abort", cancel, { once: true });
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		// A cancelled reader reports a normal end, so never send what it read.
		signal.throwIfAborted();
		if (done) {
			signal.removeEventListener("abort", cancel);
			return Buffer.concat(chunks);
		}
		size += value.byteLength;
		if (size > MAX_BODY_BYTES) {
			cancel();
			return null;
		}
		chunks.push(value);
	}
}

function requestHeaders(
	request: Request,
	path: string,
	body: Buffer,
): OutgoingHttpHeaders {
	const headers: OutgoingHttpHeaders = {};
	const connectionHeaders = (request.headers.get("connection") ?? "")
		.toLowerCase()
		.split(",")
		.map((name) => name.trim());
	for (const [name, value] of request.headers) {
		if (!DROPPED_HEADERS.has(name) && !connectionHeaders.includes(name)) {
			headers[name] = value;
		}
	}
	if (body.length > 0) {
		headers["content-length"] = body.length;
	}
	headers[constants.HTTP2_HEADER_METHOD] = request.method;
	headers[constants.HTTP2_HEADER_PATH] = path;
	return headers;
}

function toResponse(headers: IncomingHttpHeaders, body: Buffer): Response {
	const responseHeaders = new Headers();
	for (const [name, value] of Object.entries(headers)) {
		if (name.startsWith(":") || value === undefined) {
			continue;
		}
		for (const item of Array.isArray(value) ? value : [value]) {
			responseHeaders.append(name, item);
		}
	}
	return new Response(body.length > 0 ? new Uint8Array(body) : null, {
		status: Number(headers[constants.HTTP2_HEADER_STATUS]),
		headers: responseHeaders,
	});
}

function exchange(
	session: ClientHttp2Session,
	headers: OutgoingHttpHeaders,
	body: Buffer,
	signal: AbortSignal,
): Promise<Response> {
	return new Promise((resolve, reject) => {
		const stream = session.request(headers, {
			endStream: body.length === 0,
			signal,
		});
		let responseHeaders: IncomingHttpHeaders | undefined;
		let ended = false;
		let size = 0;
		const chunks: Buffer[] = [];
		stream.on("error", reject);
		stream.on("response", (received) => {
			responseHeaders = received;
		});
		stream.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				stream.destroy(new Error("Apple push response is too large"));
				return;
			}
			chunks.push(chunk);
		});
		stream.on("end", () => {
			ended = true;
		});
		stream.on("close", () => {
			if (
				!responseHeaders ||
				!ended ||
				stream.rstCode !== constants.NGHTTP2_NO_ERROR
			) {
				reject(new Error("Apple push stream closed early"));
				return;
			}
			try {
				resolve(toResponse(responseHeaders, Buffer.concat(chunks)));
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
		if (body.length > 0) {
			stream.end(body);
		}
	});
}

function connectToApple(origin: string): Socket {
	const host = new URL(origin).hostname;
	return connectTls({
		host,
		port: 443,
		servername: host,
		ALPNProtocols: ["h2"],
	});
}

/**
 * Sends requests to Apple's push service over HTTP/2. Only the origin and the
 * status may be logged: the path, headers and body hold tokens and content.
 */
export function createApplePushForwarder({
	connect = connectToApple,
	timeoutMs = REQUEST_TIMEOUT_MS,
	maxSessions = MAX_SESSIONS,
	maxInFlight = MAX_IN_FLIGHT,
}: ApplePushForwarderOptions = {}) {
	const sessions = new Map<string, PooledSession>();
	/** Every connection not yet destroyed, so also retired ones still in use. */
	const open = new Set<PooledSession>();
	let inFlight = 0;

	function retire(key: string, entry: PooledSession) {
		if (sessions.get(key) === entry) {
			sessions.delete(key);
		}
		entry.retired = true;
		if (entry.active === 0 && open.delete(entry)) {
			entry.session.destroy();
			entry.socket.destroy();
		}
	}

	function openSession(origin: string, key: string): PooledSession {
		if (open.size >= maxSessions) {
			const idle = [...sessions].find(([, entry]) => entry.active === 0);
			if (!idle) {
				throw new OverloadedError();
			}
			retire(...idle);
		}
		const socket = connect(origin);
		// The session stops listening when it ends; a late error must not throw.
		socket.on("error", () => undefined);
		const session = connectHttp2(origin, {
			settings: { enablePush: false },
			createConnection: () => socket,
		});
		const ready = new Promise<void>((resolve, reject) => {
			session.once("remoteSettings", () => {
				resolve();
			});
			session.once("close", () => {
				reject(new Error("Apple push connection closed"));
			});
		});
		ready.catch(() => undefined);
		const entry: PooledSession = {
			session,
			socket,
			ready,
			active: 0,
			retired: false,
		};
		open.add(entry);
		const drop = () => {
			retire(key, entry);
		};
		// Without an error listener a failed connection would end the process.
		session.on("error", drop);
		session.on("goaway", drop);
		session.on("close", drop);
		session.setTimeout(SESSION_IDLE_MS, drop);
		return entry;
	}

	/**
	 * Connections are shared per provider token only. Apple ties a connection to
	 * one team, and customers must not share one anyway.
	 */
	function acquire(
		origin: string,
		authorization: string,
	): [string, PooledSession] {
		const key = `${origin} ${createHash("sha256").update(authorization).digest("hex")}`;
		let entry = sessions.get(key);
		if (!entry || entry.session.closed || entry.session.destroyed) {
			if (entry) {
				retire(key, entry);
			}
			entry = openSession(origin, key);
		}
		sessions.delete(key);
		sessions.set(key, entry);
		return [key, entry];
	}

	async function send(
		origin: string,
		path: string,
		request: Request,
		signal: AbortSignal,
	): Promise<Response> {
		const body = await readBody(request, signal);
		if (!body) {
			return failure(413, "PloyPushBodyTooLarge");
		}
		const [key, entry] = acquire(
			origin,
			request.headers.get("authorization") ?? "",
		);
		const timedOut = new Promise<never>((_resolve, reject) => {
			signal.addEventListener(
				"abort",
				() => {
					reject(new Error("Apple push request timed out"));
				},
				{ once: true },
			);
		});
		entry.active++;
		try {
			return await Promise.race([
				timedOut,
				entry.ready.then(() => {
					signal.throwIfAborted();
					return exchange(
						entry.session,
						requestHeaders(request, path, body),
						body,
						signal,
					);
				}),
			]);
		} finally {
			entry.active--;
			// A connection that let a request run into the timeout may be dead.
			if (entry.retired || signal.aborted) {
				retire(key, entry);
			}
		}
	}

	return async function forward(
		origin: string,
		request: Request,
	): Promise<Response> {
		const path = request.headers.get(APPLE_PUSH_PATH_HEADER);
		if (!path?.startsWith("/")) {
			return failure(400, "PloyPushBadPath");
		}
		const fail = (status: 502 | 503 | 504, error: string) => {
			logger.warn("Apple push request failed", {
				host: new URL(origin).host,
				status,
			});
			return failure(status, error);
		};
		if (inFlight >= maxInFlight) {
			return fail(503, "PloyPushOverloaded");
		}

		inFlight++;
		const controller = new AbortController();
		const timer = setTimeout(() => {
			controller.abort();
		}, timeoutMs);
		try {
			return await send(origin, path, request, controller.signal);
		} catch (error) {
			if (controller.signal.aborted) {
				return fail(504, "PloyPushTimeout");
			}
			if (error instanceof OverloadedError) {
				return fail(503, "PloyPushOverloaded");
			}
			return fail(502, "PloyPushConnectionFailed");
		} finally {
			clearTimeout(timer);
			inFlight--;
		}
	};
}
