import { createServer, type Server } from "node:http";

import type { Socket } from "node:net";

const lastOperation = new Map<string, number>();

// Never add unbounded values (IDs, URLs, actions or errors) to this list.
export const PLATFORM_OPERATION_KINDS = [
	"deployment",
	"sandbox_create",
	"sandbox_restore",
	"sandbox_restore_attempt",
	"cron",
	"workflow",
	"queue",
	"cron_attempt",
	"workflow_attempt",
	"queue_attempt",
	"background_task",
	"cron_poll",
	"workflow_poll",
	"queue_poll",
	"timer_poll",
] as const;
export type PlatformOperationKind = (typeof PLATFORM_OPERATION_KINDS)[number];
export type PlatformOperationOutcome = "success" | "failure";

const outcomes = ["success", "failure"] as const;
const operations = new Map<string, number>(
	PLATFORM_OPERATION_KINDS.flatMap((kind) =>
		outcomes.map((outcome) => [`${kind}:${outcome}`, 0] as const),
	),
);
const httpRequests = [0, 0, 0, 0, 0];

/** Fail-open, including callers in plain JavaScript with invalid runtime values. */
export function recordPlatformOperation(
	kind: PlatformOperationKind,
	outcome: PlatformOperationOutcome,
): void {
	if (!PLATFORM_OPERATION_KINDS.includes(kind) || !outcomes.includes(outcome)) {
		return;
	}
	const key = `${kind}:${outcome}`;
	operations.set(key, (operations.get(key) ?? 0) + 1);
	lastOperation.set(kind, Math.floor(Date.now() / 1000));
}

/** Deliberately retain only the response class, never request URLs or IDs. */
export function recordPlatformHttpRequest(status: number): void {
	if (!Number.isInteger(status) || status < 100 || status > 599) {
		return;
	}
	const index = Math.floor(status / 100) - 1;
	httpRequests[index] = (httpRequests[index] ?? 0) + 1;
}

export function renderPlatformMetrics(): string {
	const memory = process.memoryUsage();
	const lines = [
		"# HELP ploy_platform_operations_total Completed platform operations.",
		"# TYPE ploy_platform_operations_total counter",
	];
	for (const kind of PLATFORM_OPERATION_KINDS) {
		for (const outcome of outcomes) {
			lines.push(
				`ploy_platform_operations_total{kind="${kind}",outcome="${outcome}"} ${operations.get(`${kind}:${outcome}`) ?? 0}`,
			);
		}
	}
	lines.push(
		"# HELP ploy_platform_last_operation_timestamp_seconds Last completed operation Unix time, or zero before the first completion.",
		"# TYPE ploy_platform_last_operation_timestamp_seconds gauge",
	);
	for (const kind of PLATFORM_OPERATION_KINDS) {
		lines.push(
			`ploy_platform_last_operation_timestamp_seconds{kind="${kind}"} ${lastOperation.get(kind) ?? 0}`,
		);
	}
	lines.push(
		"# HELP ploy_platform_http_requests_total HTTP responses by status class.",
		"# TYPE ploy_platform_http_requests_total counter",
	);
	for (let index = 0; index < httpRequests.length; index++) {
		lines.push(
			`ploy_platform_http_requests_total{status_class="${index + 1}xx"} ${httpRequests[index] ?? 0}`,
		);
	}
	for (const [name, help, value] of [
		[
			"ploy_platform_metrics_heartbeat",
			"Current Unix time in seconds.",
			Math.floor(Date.now() / 1000),
		],
		["process_uptime_seconds", "Process uptime in seconds.", process.uptime()],
		[
			"process_resident_memory_bytes",
			"Process resident memory in bytes.",
			memory.rss,
		],
		[
			"process_external_memory_bytes",
			"Process external memory in bytes.",
			memory.external,
		],
	] as const) {
		lines.push(
			`# HELP ${name} ${help}`,
			`# TYPE ${name} gauge`,
			`${name} ${value}`,
		);
	}
	lines.push(
		"# HELP process_heap_bytes Process heap memory in bytes.",
		"# TYPE process_heap_bytes gauge",
		`process_heap_bytes{state="used"} ${memory.heapUsed}`,
		`process_heap_bytes{state="total"} ${memory.heapTotal}`,
	);
	return `${lines.join("\n")}\n`;
}

let server: Server | undefined;
let starting: Promise<void> | undefined;
let stopping: Promise<void> | undefined;
const sockets = new Set<Socket>();

/** Dedicated internal listener, disabled by default. Invalid config/bind failures never break the app. */
export async function startPlatformMetrics(): Promise<void> {
	if (stopping) {
		await stopping;
	}
	if (starting) {
		return await starting;
	}
	if (server || process.env.PLOY_METRICS_ENABLED !== "true") {
		return;
	}
	const portText = process.env.PLOY_METRICS_LISTEN_PORT ?? "9464";
	if (!/^\d+$/.test(portText)) {
		return;
	}
	const port = Number(portText);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		return;
	}

	starting = new Promise<void>((resolve) => {
		try {
			const listener = createServer((request, response) => {
				if (request.url !== "/metrics") {
					response.writeHead(404).end();
					return;
				}
				if (request.method !== "GET") {
					response.writeHead(405, { Allow: "GET" }).end();
					return;
				}
				try {
					const body = renderPlatformMetrics();
					response
						.writeHead(200, {
							"Content-Type": "text/plain; version=0.0.4; charset=utf-8",
							"Cache-Control": "no-store",
						})
						.end(body);
				} catch {
					response.writeHead(503).end();
				}
			});
			server = listener;
			listener.on("connection", (socket) => {
				sockets.add(socket);
				socket.once("close", () => sockets.delete(socket));
			});
			listener.on("error", () => {
				if (server === listener) {
					server = undefined;
				}
				listener.close();
				for (const socket of sockets) {
					socket.destroy();
				}
				resolve();
			});
			listener.requestTimeout = 5000;
			listener.headersTimeout = 5000;
			listener.listen(port, "0.0.0.0", () => {
				listener.unref();
				resolve();
			});
		} catch {
			server = undefined;
			resolve();
		}
	}).finally(() => {
		starting = undefined;
	});
	return await starting;
}

/** Close even partial HTTP requests/keep-alive sockets; safe before/during startup and repeatedly. */
export async function stopPlatformMetrics(): Promise<void> {
	if (stopping) {
		return await stopping;
	}
	stopping = (async () => {
		await starting;
		const listener = server;
		server = undefined;
		if (!listener) {
			return;
		}
		await new Promise<void>((resolve) => {
			listener.close(() => resolve());
			for (const socket of sockets) {
				socket.destroy();
			}
			sockets.clear();
		});
	})().finally(() => {
		stopping = undefined;
	});
	return await stopping;
}
