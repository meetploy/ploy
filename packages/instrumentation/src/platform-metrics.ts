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
	lines.push(...renderNextjsCacheMetrics(), ...renderDbStatementMetrics());
	return `${lines.join("\n")}\n`;
}

// Next.js ISR cache aggregates. Per-project usage is logged, never a label.
export const NEXTJS_CACHE_OPERATIONS = [
	"get",
	"set",
	"delete",
	"tags_get",
	"tags_revalidate",
	"lock",
] as const;
export type NextjsCacheOperation = (typeof NEXTJS_CACHE_OPERATIONS)[number];
export const NEXTJS_CACHE_OUTCOMES = [
	"hit",
	"miss",
	"ok",
	"stored",
	"rejected",
	"acquired",
	"busy",
	"error",
	"degraded",
	"circuit_open",
] as const;
export type NextjsCacheOutcome = (typeof NEXTJS_CACHE_OUTCOMES)[number];

let nextjsCacheActive = false;
const nextjsCacheOperations = new Map<string, number>();
const nextjsCacheUsage = {
	bytes: 0,
	projects: 0,
	redisUsedMemory: 0,
	redisMaxMemory: 0,
};

/** Fail-open, like {@link recordPlatformOperation}: unknown labels are dropped. */
export function recordNextjsCacheOperation(
	operation: NextjsCacheOperation,
	outcome: NextjsCacheOutcome,
): void {
	if (
		!NEXTJS_CACHE_OPERATIONS.includes(operation) ||
		!NEXTJS_CACHE_OUTCOMES.includes(outcome)
	) {
		return;
	}
	nextjsCacheActive = true;
	const key = `${operation}:${outcome}`;
	nextjsCacheOperations.set(key, (nextjsCacheOperations.get(key) ?? 0) + 1);
}

export function setNextjsCacheUsage(bytes: number, projects: number): void {
	if (!Number.isFinite(bytes) || !Number.isFinite(projects)) {
		return;
	}
	nextjsCacheActive = true;
	nextjsCacheUsage.bytes = bytes;
	nextjsCacheUsage.projects = projects;
}

/** Only services that run the ISR cache (the broker) export these series. */
function renderNextjsCacheMetrics(): string[] {
	if (!nextjsCacheActive) {
		return [];
	}
	const lines = [
		"# HELP ploy_nextjs_cache_operations_total Next.js ISR cache operations by outcome.",
		"# TYPE ploy_nextjs_cache_operations_total counter",
	];
	for (const operation of NEXTJS_CACHE_OPERATIONS) {
		for (const outcome of NEXTJS_CACHE_OUTCOMES) {
			const value = nextjsCacheOperations.get(`${operation}:${outcome}`);
			if (value !== undefined) {
				lines.push(
					`ploy_nextjs_cache_operations_total{op="${operation}",outcome="${outcome}"} ${value}`,
				);
			}
		}
	}
	lines.push(
		"# HELP ploy_nextjs_cache_bytes Bytes accounted to the Next.js ISR cache.",
		"# TYPE ploy_nextjs_cache_bytes gauge",
		`ploy_nextjs_cache_bytes ${nextjsCacheUsage.bytes}`,
		"# HELP ploy_nextjs_cache_projects Projects with Next.js ISR cache entries.",
		"# TYPE ploy_nextjs_cache_projects gauge",
		`ploy_nextjs_cache_projects ${nextjsCacheUsage.projects}`,
		"# HELP ploy_nextjs_cache_redis_used_memory_bytes used_memory of the Redis holding the Next.js ISR cache.",
		"# TYPE ploy_nextjs_cache_redis_used_memory_bytes gauge",
		`ploy_nextjs_cache_redis_used_memory_bytes ${nextjsCacheUsage.redisUsedMemory}`,
		"# HELP ploy_nextjs_cache_redis_maxmemory_bytes maxmemory of the Redis holding the Next.js ISR cache (0: unlimited).",
		"# TYPE ploy_nextjs_cache_redis_maxmemory_bytes gauge",
		`ploy_nextjs_cache_redis_maxmemory_bytes ${nextjsCacheUsage.redisMaxMemory}`,
	);
	return lines;
}

// Statements of the DB service, over all databases. The database that refuses is
// logged, never a label.
export const DB_STATEMENT_OUTCOMES = ["sent", "refused", "abandoned"] as const;
export type DbStatementOutcome = (typeof DB_STATEMENT_OUTCOMES)[number];

export interface DbStatementCounts {
	/** Databases with an open or waiting statement, or a recent refusal. */
	databases: number;
	/** Places taken, including those of unanswered statements. */
	open: number;
	/** Places held by statements the service stopped waiting for. */
	unanswered: number;
	waiting: number;
	/** The most places one database has taken. */
	busiest: number;
}

const dbStatements = new Map<DbStatementOutcome, number>(
	DB_STATEMENT_OUTCOMES.map((outcome) => [outcome, 0]),
);
const dbStatementWaits = { count: 0, seconds: 0 };
let readDbStatementCounts: (() => DbStatementCounts) | undefined;

/** Exports the statement series, reading the gauges at every scrape. */
export function observeDbStatements(counts: () => DbStatementCounts): void {
	readDbStatementCounts = counts;
}

export function recordDbStatement(outcome: DbStatementOutcome): void {
	const total = dbStatements.get(outcome);
	if (total !== undefined) {
		dbStatements.set(outcome, total + 1);
	}
}

/** Time a statement stood in line, whether or not it was sent in the end. */
export function recordDbStatementWait(waitMs: number): void {
	dbStatementWaits.count++;
	dbStatementWaits.seconds += waitMs / 1000;
}

/** Only the DB service exports these series. */
function renderDbStatementMetrics(): string[] {
	if (!readDbStatementCounts) {
		return [];
	}
	const { databases, open, unanswered, waiting, busiest } =
		readDbStatementCounts();
	return [
		"# HELP ploy_db_statements_total Statements sent to a database, refused, or abandoned by a caller that left the line.",
		"# TYPE ploy_db_statements_total counter",
		...[...dbStatements].map(
			([outcome, total]) =>
				`ploy_db_statements_total{outcome="${outcome}"} ${total}`,
		),
		"# HELP ploy_db_statement_waits_total Statements that had to wait for a place.",
		"# TYPE ploy_db_statement_waits_total counter",
		`ploy_db_statement_waits_total ${dbStatementWaits.count}`,
		"# HELP ploy_db_statement_wait_seconds_total Time statements spent waiting for a place.",
		"# TYPE ploy_db_statement_wait_seconds_total counter",
		`ploy_db_statement_wait_seconds_total ${dbStatementWaits.seconds}`,
		"# HELP ploy_db_statement_places Places taken by open statements, those held by unanswered ones, and statements in line.",
		"# TYPE ploy_db_statement_places gauge",
		`ploy_db_statement_places{state="open"} ${open}`,
		`ploy_db_statement_places{state="unanswered"} ${unanswered}`,
		`ploy_db_statement_places{state="waiting"} ${waiting}`,
		"# HELP ploy_db_statement_places_busiest Most places one database has taken.",
		"# TYPE ploy_db_statement_places_busiest gauge",
		`ploy_db_statement_places_busiest ${busiest}`,
		"# HELP ploy_db_statement_databases Databases with an open or waiting statement, or a recent refusal.",
		"# TYPE ploy_db_statement_databases gauge",
		`ploy_db_statement_databases ${databases}`,
	];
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
/** Last `INFO memory` sample of the ISR cache's Redis. */
export function setNextjsCacheRedisMemory(
	usedMemory: number,
	maxMemory: number,
): void {
	if (!Number.isFinite(usedMemory) || !Number.isFinite(maxMemory)) {
		return;
	}
	nextjsCacheActive = true;
	nextjsCacheUsage.redisUsedMemory = usedMemory;
	nextjsCacheUsage.redisMaxMemory = maxMemory;
}
