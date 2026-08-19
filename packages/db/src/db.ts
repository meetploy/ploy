import { instrumentDrizzle } from "@kubiks/otel-drizzle";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient, type PoolConfig } from "pg";

import { createThrottledErrorLogger, logger } from "@meetploy/logger";

import { patchClientQuery } from "./query-tags.js";
import { relations } from "./relations.js";

const SLOW_POOL_ACQUIRE_MS = Number(
	process.env.DB_SLOW_POOL_ACQUIRE_MS ?? "250",
);

type PoolConnectCallback = (
	error: Error | undefined,
	client: PoolClient | undefined,
	release: (error?: unknown) => void,
) => void;

class ObservedPool extends Pool {
	private readonly newClients = new WeakSet<PoolClient>();

	public constructor(config: PoolConfig) {
		super(config);
		this.on("connect", (client) => this.newClients.add(client));
	}

	public override connect(): Promise<PoolClient>;
	public override connect(callback: PoolConnectCallback): void;
	public override connect(
		callback?: PoolConnectCallback,
	): Promise<PoolClient> | void {
		const startedAt = performance.now();
		const startPool = {
			total: this.totalCount,
			idle: this.idleCount,
			waiting: this.waitingCount,
		};
		const span = trace.getTracer("@meetploy/db").startSpan("db.pool.acquire", {
			attributes: {
				"db.system": "postgresql",
				"db.pool.total_connections.start": startPool.total,
				"db.pool.idle_connections.start": startPool.idle,
				"db.pool.waiting_requests.start": startPool.waiting,
			},
		});

		const finish = (error?: Error, client?: PoolClient) => {
			const durationMs = performance.now() - startedAt;
			const isNewConnection = client ? this.newClients.delete(client) : false;
			span.setAttributes({
				"db.pool.acquire.duration_ms": durationMs,
				"db.pool.connection.new": isNewConnection,
				"db.pool.total_connections.end": this.totalCount,
				"db.pool.idle_connections.end": this.idleCount,
				"db.pool.waiting_requests.end": this.waitingCount,
			});

			if (error) {
				span.recordException(error);
				span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
			} else {
				span.setStatus({ code: SpanStatusCode.OK });
			}

			if (durationMs >= SLOW_POOL_ACQUIRE_MS || error) {
				logger.warn("Slow or failed database pool acquisition", {
					...(error ? { err: error } : {}),
					durationMs: Math.round(durationMs),
					isNewConnection,
					poolTotal: this.totalCount,
					poolIdle: this.idleCount,
					poolWaiting: this.waitingCount,
					traceId: span.spanContext().traceId,
				});
			}

			span.end();
		};

		if (callback) {
			super.connect((error, client, release) => {
				finish(error, client);
				callback(error, client, release);
			});
			return;
		}

		return super.connect().then(
			(client) => {
				finish(undefined, client);
				return client;
			},
			(error: Error) => {
				finish(error);
				throw error;
			},
		);
	}
}

// Single shared pool for all database connections within this process.
// Note: each Node process that imports this module gets its own pool instance,
// so keep max low to avoid exhausting PostgreSQL's connection limit across services.
export const pool: Pool = new ObservedPool({
	connectionString:
		process.env.DATABASE_URL ?? "postgres://postgres:pw@localhost:5433/ploy",
	application_name:
		process.env.PGAPPNAME ?? process.env.OTEL_SERVICE_NAME ?? "ploy",
	// Connection pool limits and timeouts
	max: parseInt(process.env.DB_POOL_MAX ?? "5", 10), // Maximum connections per process (default 5)
	min: parseInt(process.env.DB_POOL_MIN ?? "0", 10), // Minimum idle connections (default 0, connect on demand)
	idleTimeoutMillis: 30000, // Close idle connections after 30 seconds
	connectionTimeoutMillis: 10000, // Fail to connect after 10 seconds
	statement_timeout: 60000, // Kill queries after 60 seconds
	// Keep-alive settings to maintain persistent connections
	keepAlive: true,
	keepAliveInitialDelayMillis: 10000, // Send keepalive probes after 10s idle
	allowExitOnIdle: false, // Prevent process exit when connections are idle
});

// Log pool errors to help diagnose connection issues. An unreachable database
// emits one of these per pooled client, repeatedly, for as long as the outage
// lasts, so the stream is throttled: the first error and a heartbeat every few
// minutes stay at `error`, the rest are demoted to `warn`.
const poolErrorLogger = createThrottledErrorLogger(logger);

pool.on("error", (err) => {
	poolErrorLogger.fail("Unexpected database pool error", { err });
});

// Log when pool connects (trace level to avoid noise in production)
pool.on("connect", (client) => {
	patchClientQuery(client);
	logger.trace("New database connection established");
});

// Log when connections are removed from pool
pool.on("remove", () => {
	logger.trace("Database connection removed from pool");
});

const instrumentedPool = instrumentDrizzle(pool, {
	dbSystem: "postgresql",
	dbName: "ploy",
	captureQueryText: true,
	maxQueryTextLength: 2000,
});

export const db = drizzle({
	client: instrumentedPool,
	casing: "snake_case",
	relations,
});

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Run a write inside a transaction with a bounded per-statement timeout.
 *
 * The pool has a global 60s statement_timeout, which is far too long for
 * high-frequency batch processors: a single slow or lock-contended query would
 * pin one of the few pooled connections for up to a minute and starve the rest
 * of the process. Scoping a short timeout here makes such a query fail fast and
 * release its connection immediately, so the work is retried later instead of
 * cascading into a process-wide slowdown.
 */
export async function withStatementTimeout<T>(
	timeoutMs: number,
	fn: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
	return await db.transaction(async (tx) => {
		await tx.execute(
			sql.raw(`SET LOCAL statement_timeout = ${String(Math.floor(timeoutMs))}`),
		);
		return await fn(tx);
	});
}

export async function closeDatabase(): Promise<void> {
	try {
		await pool.end();
		logger.info("Database connection pool closed");
	} catch (error) {
		logger.error(
			"Error closing database connection pool",
			error instanceof Error ? error : new Error(String(error)),
		);
		throw error;
	}
}
