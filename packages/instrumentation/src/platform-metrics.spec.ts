import { createServer } from "node:http";
import { connect as connectSocket } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
	NEXTJS_CACHE_OPERATIONS,
	NEXTJS_CACHE_OUTCOMES,
	observeDbStatements,
	recordDbResponseMemoryError,
	recordDbStatement,
	PLATFORM_OPERATION_KINDS,
	recordNextjsCacheOperation,
	recordPlatformHttpRequest,
	recordPlatformOperation,
	renderPlatformMetrics,
	setNextjsCacheRedisMemory,
	setNextjsCacheUsage,
	startPlatformMetrics,
	stopPlatformMetrics,
	type NextjsCacheOperation,
	type NextjsCacheOutcome,
	type PlatformOperationKind,
	type PlatformOperationOutcome,
} from "./platform-metrics.js";

async function freePort(): Promise<number> {
	const probe = createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const address = probe.address();
	if (!address || typeof address === "string") {
		throw new Error("No port");
	}
	await new Promise<void>((resolve) => probe.close(() => resolve()));
	return address.port;
}

async function enable(): Promise<string> {
	const port = await freePort();
	vi.stubEnv("PLOY_METRICS_ENABLED", "true");
	vi.stubEnv("PLOY_METRICS_LISTEN_PORT", String(port));
	await startPlatformMetrics();
	return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
	await stopPlatformMetrics();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("platform metrics", () => {
	it("preinitializes the finite label set and accepts only runtime allowlisted labels", () => {
		const before = renderPlatformMetrics();
		for (const kind of PLATFORM_OPERATION_KINDS) {
			for (const outcome of ["success", "failure"]) {
				expect(before).toContain(
					`ploy_platform_operations_total{kind="${kind}",outcome="${outcome}"} 0`,
				);
			}
		}
		expect(() =>
			recordPlatformOperation(
				"https://private/id" as PlatformOperationKind,
				"success",
			),
		).not.toThrow();
		expect(() =>
			recordPlatformOperation("cron", "secret" as PlatformOperationOutcome),
		).not.toThrow();
		expect(() =>
			recordPlatformOperation(
				null as unknown as PlatformOperationKind,
				"success",
			),
		).not.toThrow();
		expect(renderPlatformMetrics()).not.toMatch(/private|secret/);
		recordPlatformOperation("deployment", "success");
		recordPlatformOperation("deployment", "failure");
		expect(renderPlatformMetrics()).toContain(
			'ploy_platform_operations_total{kind="deployment",outcome="success"} 1',
		);
		expect(renderPlatformMetrics()).toContain(
			'ploy_platform_operations_total{kind="deployment",outcome="failure"} 1',
		);
	});

	it("records only HTTP status classes", () => {
		recordPlatformHttpRequest(201);
		recordPlatformHttpRequest(599);
		for (const invalid of [0, 99, 600, NaN, Infinity, 200.1]) {
			recordPlatformHttpRequest(invalid);
		}
		const body = renderPlatformMetrics();
		expect(body).toContain(
			'ploy_platform_http_requests_total{status_class="2xx"} 1',
		);
		expect(body).toContain(
			'ploy_platform_http_requests_total{status_class="5xx"} 1',
		);
		expect(body.match(/^ploy_platform_http_requests_total/gm)).toHaveLength(5);
	});

	it("serves only GET /metrics with heartbeat, uptime and memory", async () => {
		const base = await enable();
		const earliest = Math.floor(Date.now() / 1000);
		const response = await fetch(`${base}/metrics`);
		const body = await response.text();
		const latest = Math.floor(Date.now() / 1000);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain(
			"text/plain; version=0.0.4",
		);
		const heartbeats = body.match(/^ploy_platform_metrics_heartbeat\b.*$/gm);
		expect(heartbeats).toEqual([
			expect.stringMatching(/^ploy_platform_metrics_heartbeat \d+$/),
		]);
		const heartbeat = Number(heartbeats![0].split(" ")[1]);
		expect(heartbeat).toBeGreaterThanOrEqual(earliest);
		expect(heartbeat).toBeLessThanOrEqual(latest);
		expect(body).toMatch(/process_uptime_seconds \d/);
		expect(body).toMatch(/process_resident_memory_bytes \d/);
		expect(body).toMatch(/process_heap_bytes\{state="used"\} \d/);
		expect((await fetch(`${base}/metrics`, { method: "POST" })).status).toBe(
			405,
		);
		expect((await fetch(`${base}/metrics`, { method: "HEAD" })).status).toBe(
			405,
		);
		expect((await fetch(`${base}/metrics?secret=id`)).status).toBe(404);
		expect((await fetch(`${base}/health`)).status).toBe(404);
	});

	it("defaults to disabled and requires literal true", async () => {
		const port = await freePort();
		vi.stubEnv("PLOY_METRICS_LISTEN_PORT", String(port));
		for (const value of [undefined, "false", "1", "TRUE"]) {
			vi.stubEnv("PLOY_METRICS_ENABLED", value);
			await startPlatformMetrics();
			await expect(fetch(`http://127.0.0.1:${port}/metrics`)).rejects.toThrow();
		}
	});

	it.each(["", "0", "-1", "65536", "abc", "9464x", "1.2", " 9464"])(
		"fails open for invalid port %j",
		async (port) => {
			vi.stubEnv("PLOY_METRICS_ENABLED", "true");
			vi.stubEnv("PLOY_METRICS_LISTEN_PORT", port);
			await expect(startPlatformMetrics()).resolves.toBeUndefined();
			await expect(stopPlatformMetrics()).resolves.toBeUndefined();
		},
	);

	it("uses default port 9464", async () => {
		vi.stubEnv("PLOY_METRICS_ENABLED", "true");
		vi.stubEnv("PLOY_METRICS_LISTEN_PORT", undefined);
		await startPlatformMetrics();
		expect((await fetch("http://127.0.0.1:9464/metrics")).status).toBe(200);
	});

	it("fails open on occupied ports and permits retry", async () => {
		const occupied = createServer();
		await new Promise<void>((resolve) =>
			occupied.listen(0, "0.0.0.0", resolve),
		);
		try {
			const address = occupied.address();
			if (!address || typeof address === "string") {
				throw new Error("No port");
			}
			vi.stubEnv("PLOY_METRICS_ENABLED", "true");
			vi.stubEnv("PLOY_METRICS_LISTEN_PORT", String(address.port));
			await expect(startPlatformMetrics()).resolves.toBeUndefined();
		} finally {
			await new Promise<void>((resolve) => occupied.close(() => resolve()));
		}
		await startPlatformMetrics();
		await stopPlatformMetrics();
	});

	it("handles concurrent starts/stops, in-flight partial requests and restart", async () => {
		await stopPlatformMetrics();
		const base = await enable();
		await Promise.all([startPlatformMetrics(), startPlatformMetrics()]);
		const socket = connect(Number(new URL(base).port), "127.0.0.1");
		await new Promise<void>((resolve) => socket.once("connect", resolve));
		socket.write("GET /metrics HTTP/1.1\r\nHost: localhost\r\n");
		const closed = new Promise<void>((resolve) =>
			socket.once("close", () => resolve()),
		);
		await Promise.all([stopPlatformMetrics(), stopPlatformMetrics()]);
		await closed;
		await startPlatformMetrics();
		expect((await fetch(`${base}/metrics`)).status).toBe(200);
		await stopPlatformMetrics();
		const start = startPlatformMetrics();
		await stopPlatformMetrics();
		await start;
		await expect(fetch(`${base}/metrics`)).rejects.toThrow();
	});

	it("returns 503 on scrape failure without failing the application API", async () => {
		const base = await enable();
		vi.spyOn(process, "memoryUsage").mockImplementation(() => {
			throw new Error("unavailable");
		});
		expect(() => recordPlatformOperation("cron", "failure")).not.toThrow();
		expect((await fetch(`${base}/metrics`)).status).toBe(503);
	});
});
function connect(port: number, host: string) {
	const socket = connectSocket(port, host);
	// The server intentionally resets incomplete requests on shutdown.
	socket.on("error", () => undefined);
	return socket;
}
it("exports zero-initialized last completion timestamps and updates polling liveness", () => {
	expect(renderPlatformMetrics()).toContain(
		'ploy_platform_last_operation_timestamp_seconds{kind="timer_poll"} 0',
	);
	vi.spyOn(Date, "now").mockReturnValue(1700000000000);
	recordPlatformOperation("timer_poll", "failure");
	expect(renderPlatformMetrics()).toContain(
		'ploy_platform_last_operation_timestamp_seconds{kind="timer_poll"} 1700000000',
	);
	expect(renderPlatformMetrics()).toContain(
		'ploy_platform_operations_total{kind="timer_poll",outcome="failure"} 1',
	);
});

it("exports Next.js ISR cache aggregates with fixed labels only once used", () => {
	expect(renderPlatformMetrics()).not.toContain("ploy_nextjs_cache");

	recordNextjsCacheOperation("set", "rejected");
	recordNextjsCacheOperation("set", "rejected");
	recordNextjsCacheOperation("get", "hit");
	recordNextjsCacheOperation("project-secret" as NextjsCacheOperation, "hit");
	recordNextjsCacheOperation("get", "project-secret" as NextjsCacheOutcome);
	recordNextjsCacheOperation("get", "circuit_open");
	recordNextjsCacheOperation("tags_revalidate", "degraded");
	setNextjsCacheUsage(4096, 3);
	setNextjsCacheUsage(Number.NaN, 1);
	setNextjsCacheRedisMemory(700, 1000);
	setNextjsCacheRedisMemory(Number.NaN, 1);

	const body = renderPlatformMetrics();
	expect(body).toContain(
		'ploy_nextjs_cache_operations_total{op="get",outcome="circuit_open"} 1',
	);
	expect(body).toContain(
		'ploy_nextjs_cache_operations_total{op="tags_revalidate",outcome="degraded"} 1',
	);
	expect(body).toContain("ploy_nextjs_cache_redis_used_memory_bytes 700");
	expect(body).toContain("ploy_nextjs_cache_redis_maxmemory_bytes 1000");
	expect(body).toContain(
		'ploy_nextjs_cache_operations_total{op="set",outcome="rejected"} 2',
	);
	expect(body).toContain(
		'ploy_nextjs_cache_operations_total{op="get",outcome="hit"} 1',
	);
	expect(body).toContain("ploy_nextjs_cache_bytes 4096");
	expect(body).toContain("ploy_nextjs_cache_projects 3");
	expect(body).not.toContain("project-secret");
	for (const line of body
		.split("\n")
		.filter((entry) =>
			entry.startsWith("ploy_nextjs_cache_operations_total"),
		)) {
		const [, op, outcome] =
			/\{op="([^"]+)",outcome="([^"]+)"\}/.exec(line) ?? [];
		expect(NEXTJS_CACHE_OPERATIONS).toContain(op);
		expect(NEXTJS_CACHE_OUTCOMES).toContain(outcome);
	}
});

it("registers every Next.js ISR cache series with HELP, TYPE and bounded labels", () => {
	for (const operation of NEXTJS_CACHE_OPERATIONS) {
		for (const outcome of NEXTJS_CACHE_OUTCOMES) {
			recordNextjsCacheOperation(operation, outcome);
		}
	}
	recordNextjsCacheOperation("unlock", "disabled");
	setNextjsCacheUsage(268435456, 12);

	const body = renderPlatformMetrics();
	for (const [name, type] of [
		["ploy_nextjs_cache_operations_total", "counter"],
		["ploy_nextjs_cache_bytes", "gauge"],
		["ploy_nextjs_cache_projects", "gauge"],
	] as const) {
		expect(body).toContain(`# HELP ${name} `);
		expect(body).toContain(`# TYPE ${name} ${type}`);
	}
	expect(body).toContain(
		'ploy_nextjs_cache_operations_total{op="unlock",outcome="disabled"} 2',
	);
	expect(body).toContain("ploy_nextjs_cache_bytes 268435456");
	expect(body).toContain("ploy_nextjs_cache_projects 12");
	const series = body
		.split("\n")
		.filter((line) => line.startsWith("ploy_nextjs_cache_operations_total{"));
	expect(series).toHaveLength(
		NEXTJS_CACHE_OPERATIONS.length * NEXTJS_CACHE_OUTCOMES.length,
	);
	expect(
		body
			.split("\n")
			.filter((line) => /^ploy_nextjs_cache_(bytes|projects) /.test(line)),
	).toHaveLength(2);
});

it("exports DB statement aggregates only for the service that observes them", () => {
	expect(renderPlatformMetrics()).not.toContain("ploy_db_");

	observeDbStatements(() => ({
		unanswered: 9,
		waiting: 4,
		mostUnanswered: 8,
	}));
	recordDbStatement("sent");
	recordDbStatement("sent");
	recordDbStatement("refused");
	recordDbStatement("db-secret" as "sent");
	recordDbResponseMemoryError("retried_answered");
	recordDbResponseMemoryError("not_retried");
	recordDbResponseMemoryError("not_retried");
	recordDbResponseMemoryError("db-secret" as "not_retried");

	const body = renderPlatformMetrics();
	expect(body.match(/^ploy_db_.*$/gm)).toEqual([
		'ploy_db_statements_total{outcome="sent"} 2',
		'ploy_db_statements_total{outcome="refused"} 1',
		'ploy_db_statements_open{state="unanswered"} 9',
		'ploy_db_statements_open{state="waiting"} 4',
		"ploy_db_statements_most_unanswered 8",
		'ploy_db_response_memory_errors_total{outcome="retried_answered"} 1',
		'ploy_db_response_memory_errors_total{outcome="retried_failed"} 0',
		'ploy_db_response_memory_errors_total{outcome="not_retried"} 2',
	]);
});
