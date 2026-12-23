import { setTimeout as sleep } from "node:timers/promises";

import { logger } from "@meetploy/logger";
import { DB_BUDGETS_MS, dbRequestBudget } from "@meetploy/shared";

const DEFAULT_DB_SERVICE_URL = "http://localhost:4004";

class DbServiceHttpError extends Error {
	public constructor(
		public readonly status: number,
		public readonly body: string,
		message: string,
	) {
		super(message);
	}
}

function isNamespaceNotReady(error: unknown): boolean {
	// apps/db wraps libSQL data-plane errors in HTTP 500. A 404 from the
	// DB service itself is a bad route, NOT namespace readiness. Likewise,
	// control-plane Turso API errors and arbitrary SQL errors must fail fast.
	if (!(error instanceof DbServiceHttpError) || error.status !== 500) {
		return false;
	}
	try {
		const envelope = JSON.parse(error.body) as {
			error?: unknown;
			success?: boolean;
		};
		return (
			envelope.success === false &&
			typeof envelope.error === "string" &&
			/^(?:LibsqlError: )?SERVER_ERROR: Server returned HTTP status 404: Namespace not found(?:$|\b)/i.test(
				envelope.error,
			)
		);
	} catch {
		return false;
	}
}

/**
 * The DB service creates a database on its first query and answers only once
 * the new database serves queries, which takes up to 60s
 * (TURSO_DATABASE_READY_TIMEOUT_MS in @meetploy/db). The probe must outlast
 * that (plus the Turso API calls before it), or a first deploy aborts while
 * its database is being provisioned.
 */
export const DATABASE_READY_PROBE_TIMEOUT_MS = 90_000;
/** Bounds all probes together, so retries cannot stack probe timeouts. */
const DATABASE_READY_DEADLINE_MS = 120_000;

/** Retry only a read-only namespace probe, never customer SQL or auth DDL. */
export async function waitForDatabaseReady(
	databaseId: string,
	dbServiceUrl: string,
): Promise<void> {
	const deadline = Date.now() + DATABASE_READY_DEADLINE_MS;
	for (let attempt = 0; ; attempt++) {
		try {
			await postToDbService(
				{ databaseId, method: "prepare", query: "SELECT 1" },
				dbServiceUrl,
				Math.max(
					1_000,
					Math.min(DATABASE_READY_PROBE_TIMEOUT_MS, deadline - Date.now()),
				),
			);
			return;
		} catch (error) {
			if (
				attempt >= 7 ||
				Date.now() >= deadline ||
				!isNamespaceNotReady(error)
			) {
				throw error;
			}
			await sleep(Math.min(250 * 2 ** attempt, 2_000));
		}
	}
}

interface DbServicePayload {
	databaseId: string;
	organizationId?: string;
	method: "prepare" | "exec" | "migrate";
	query: string;
	params?: unknown[];
}

interface DbServiceResult<T = unknown> {
	results: T[];
	success: boolean;
	meta: {
		duration: number;
		rows_read: number;
		rows_written: number;
	};
}

function getDbServiceUrl(configuredDbUrl = process.env.DB_URL): string {
	if (configuredDbUrl && configuredDbUrl.trim().length > 0) {
		return configuredDbUrl.trim().replace(/\/$/, "");
	}

	return DEFAULT_DB_SERVICE_URL;
}

async function postToDbService<T>(
	payload: DbServicePayload,
	dbServiceUrl = getDbServiceUrl(),
	// Migrations rebuild whole tables, so deploy work is never held to the
	// limits of a worker's query.
	budgetMs: number = DB_BUDGETS_MS.longRunning,
): Promise<T> {
	const url = `${dbServiceUrl}/`;
	const budget = dbRequestBudget(budgetMs);
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...budget.headers },
			body: JSON.stringify(payload),
			signal: budget.signal,
		});
	} catch (error) {
		const cause = error instanceof Error ? error : new Error(String(error));
		const causeChain: string[] = [];
		let current: unknown = cause;
		while (current instanceof Error) {
			causeChain.push(current.message);
			current = (current as { cause?: unknown }).cause;
		}
		logger.error("DB service request failed to send", {
			err: cause,
			url,
			method: payload.method,
			databaseId: payload.databaseId,
			organizationId: payload.organizationId ?? null,
			causeChain,
		});
		throw new Error(
			`DB service unreachable at ${url} (${payload.method} for ${payload.databaseId}): ${causeChain.join(" -> ")}`,
			{ cause },
		);
	}

	if (!response.ok) {
		const errorText = await response.text();
		logger.error("DB service request returned error response", {
			url,
			method: payload.method,
			databaseId: payload.databaseId,
			organizationId: payload.organizationId ?? null,
			status: response.status,
			statusText: response.statusText,
			body: errorText.slice(0, 2000),
		});
		throw new DbServiceHttpError(
			response.status,
			errorText,
			`DB service request failed (${payload.method}) for ${payload.databaseId}: HTTP ${String(response.status)} ${response.statusText}: ${errorText}`,
		);
	}

	const result = (await response.json()) as T;
	if (
		result &&
		typeof result === "object" &&
		"success" in result &&
		result.success === false
	) {
		throw new Error(
			`DB service reported SQL failure for ${payload.databaseId}: ${JSON.stringify(result)}`,
		);
	}
	return result;
}

export async function execDatabaseQuery(
	payload: Omit<DbServicePayload, "method" | "params"> & {
		migration?: boolean;
	},
	dbServiceUrl?: string,
): Promise<unknown> {
	logger.info("Executing database SQL", {
		databaseId: payload.databaseId,
		organizationId: payload.organizationId ?? null,
	});

	const { migration, ...queryPayload } = payload;
	return await postToDbService(
		{
			...queryPayload,
			method: migration ? "migrate" : "exec",
		},
		dbServiceUrl,
	);
}

export async function prepareDatabaseQuery<T>(
	payload: Omit<DbServicePayload, "method">,
	dbServiceUrl?: string,
): Promise<DbServiceResult<T>> {
	logger.info("Preparing database SQL", {
		databaseId: payload.databaseId,
		organizationId: payload.organizationId ?? null,
	});

	return await postToDbService<DbServiceResult<T>>(
		{
			...payload,
			method: "prepare",
		},
		dbServiceUrl,
	);
}
