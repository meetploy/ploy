import { logger } from "@meetploy/logger";
import { DB_BUDGET_HEADER, DB_BUDGETS_MS } from "@meetploy/shared";

import { httpClient, type HttpClientOptions } from "./http-client.js";

const DEFAULT_DB_SERVICE_URLS = ["http://localhost:4004", "http://db:80"];
const MAX_QUERY_PREVIEW_LENGTH = 200;

interface DbServicePayload {
	databaseId: string;
	organizationId?: string;
	method: "prepare" | "multi" | "exec" | "dump" | "batch";
	query?: string;
	params?: unknown[];
	statements?: Array<{ query: string; params?: unknown[] }>;
	/**
	 * Run the query on a connection the database keeps read-only, so the
	 * database itself refuses any write. A refused write answers 403.
	 */
	readOnly?: boolean;
}

interface DbServiceContext {
	databaseId: string;
	operation: string;
	query?: string;
	method: DbServicePayload["method"];
}

interface DbServiceAttemptError {
	url: string;
	message: string;
	cause?: string;
	code?: string;
}

export function getDbServiceBaseUrls(
	configuredDbUrl = process.env.DB_URL,
): string[] {
	if (configuredDbUrl && configuredDbUrl.trim().length > 0) {
		return [configuredDbUrl.trim().replace(/\/$/, "")];
	}

	return DEFAULT_DB_SERVICE_URLS;
}

export function getDbTransportErrorDetails(error: unknown): {
	message: string;
	cause?: string;
	code?: string;
} {
	if (!(error instanceof Error)) {
		return {
			message: String(error),
		};
	}

	const causeMessages: string[] = [];
	let causeCode: string | undefined;
	let currentCause: unknown = error.cause;
	const seen = new Set<unknown>();

	while (
		currentCause !== null &&
		currentCause !== undefined &&
		!seen.has(currentCause)
	) {
		seen.add(currentCause);

		if (currentCause instanceof Error) {
			causeMessages.push(currentCause.message);
			const errorWithCode = currentCause as Error & { code?: unknown };
			if (
				causeCode === undefined &&
				typeof errorWithCode.code === "string" &&
				errorWithCode.code.length > 0
			) {
				causeCode = errorWithCode.code;
			}
			currentCause = currentCause.cause;
			continue;
		}

		if (typeof currentCause === "object") {
			const causeRecord = currentCause as {
				message?: unknown;
				code?: unknown;
				cause?: unknown;
			};
			if (typeof causeRecord.message === "string") {
				causeMessages.push(causeRecord.message);
			}
			if (
				causeCode === undefined &&
				typeof causeRecord.code === "string" &&
				causeRecord.code.length > 0
			) {
				causeCode = causeRecord.code;
			}
			currentCause = causeRecord.cause;
			continue;
		}

		if (
			typeof currentCause === "string" ||
			typeof currentCause === "number" ||
			typeof currentCause === "boolean" ||
			typeof currentCause === "bigint" ||
			typeof currentCause === "symbol"
		) {
			causeMessages.push(String(currentCause));
		} else {
			causeMessages.push("unknown transport error cause");
		}
		break;
	}

	return {
		message: error.message,
		cause: causeMessages.length > 0 ? causeMessages.join(" | ") : undefined,
		code: causeCode,
	};
}

function getQueryPreview(query?: string): string | undefined {
	if (!query) {
		return undefined;
	}

	const normalizedQuery = query.replace(/\s+/g, " ").trim();
	if (normalizedQuery.length <= MAX_QUERY_PREVIEW_LENGTH) {
		return normalizedQuery;
	}

	return `${normalizedQuery.slice(0, MAX_QUERY_PREVIEW_LENGTH)}...`;
}

function buildDbServiceUrl(baseUrl: string): string {
	return `${baseUrl.replace(/\/$/, "")}/`;
}

function formatAttemptSummary(attempts: DbServiceAttemptError[]): string {
	return attempts
		.map((attempt) =>
			[
				attempt.url,
				attempt.code ? `code=${attempt.code}` : null,
				`message=${attempt.message}`,
				attempt.cause ? `cause=${attempt.cause}` : null,
			]
				.filter(Boolean)
				.join(" "),
		)
		.join("; ");
}

export async function fetchOldestRestorePoint(
	options: Pick<HttpClientOptions, "timeout"> = {},
): Promise<string | null> {
	const dbServiceBaseUrls = getDbServiceBaseUrls();
	const attempts: DbServiceAttemptError[] = [];
	let lastError: unknown;

	for (const baseUrl of dbServiceBaseUrls) {
		const requestUrl = `${baseUrl.replace(/\/$/, "")}/backup/oldest-restore-point`;

		try {
			const response = await httpClient(requestUrl, {
				method: "GET",
				timeout: options.timeout,
			});

			if (!response.ok) {
				attempts.push({
					url: requestUrl,
					message: `HTTP ${String(response.status)}`,
				});
				continue;
			}

			const payload = (await response.json()) as {
				oldestRestorePoint?: string | null;
			};
			return payload.oldestRestorePoint ?? null;
		} catch (error) {
			lastError = error;
			const details = getDbTransportErrorDetails(error);
			attempts.push({
				url: requestUrl,
				message: details.message,
				cause: details.cause,
				code: details.code,
			});
		}
	}

	logger.warn("Failed to fetch oldest restore point from DB service", {
		configuredDbUrl: process.env.DB_URL ?? null,
		attempts,
		error: lastError instanceof Error ? lastError.message : undefined,
	});

	return null;
}

/**
 * Sends one request to the DB service. The timeout is also the budget the
 * service gets, so it answers (or fails) before this side gives up.
 */
export async function postToDbService(
	payload: DbServicePayload,
	context: DbServiceContext,
	options: Pick<HttpClientOptions, "timeout"> = {},
): Promise<Response> {
	const timeout = options.timeout ?? DB_BUDGETS_MS.console;
	const dbServiceBaseUrls = getDbServiceBaseUrls();
	const attempts: DbServiceAttemptError[] = [];
	let lastError: unknown;

	for (const baseUrl of dbServiceBaseUrls) {
		const requestUrl = buildDbServiceUrl(baseUrl);

		try {
			return await httpClient(requestUrl, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					[DB_BUDGET_HEADER]: String(timeout),
				},
				body: JSON.stringify(payload),
				timeout,
			});
		} catch (error) {
			lastError = error;
			const details = getDbTransportErrorDetails(error);
			attempts.push({
				url: requestUrl,
				message: details.message,
				cause: details.cause,
				code: details.code,
			});
			// The service got the request and may still run it: sending it to the
			// next URL could apply a write twice.
			if (error instanceof Error && error.name === "TimeoutError") {
				break;
			}
		}
	}

	logger.error("DB service request failed", {
		databaseId: context.databaseId,
		operation: context.operation,
		method: context.method,
		queryPreview: getQueryPreview(context.query),
		configuredDbUrl: process.env.DB_URL ?? null,
		attempts,
	});

	throw new Error(
		`DB service request failed for ${context.operation}: ${formatAttemptSummary(attempts)}`,
		{
			cause: lastError instanceof Error ? lastError : undefined,
		},
	);
}

/**
 * Drops a database's backing storage (Turso database or local SQLite files).
 * Safe to repeat. Throws when no DB service confirms the deletion.
 */
export async function deleteDatabaseStorage(
	databaseId: string,
	options: Pick<HttpClientOptions, "timeout"> = {},
): Promise<void> {
	const attempts: DbServiceAttemptError[] = [];
	let lastError: unknown;

	for (const baseUrl of getDbServiceBaseUrls()) {
		const requestUrl = `${baseUrl.replace(/\/$/, "")}/databases/${encodeURIComponent(databaseId)}`;

		let response: Response;
		try {
			response = await httpClient(requestUrl, {
				method: "DELETE",
				timeout: options.timeout,
			});
		} catch (error) {
			lastError = error;
			const details = getDbTransportErrorDetails(error);
			attempts.push({
				url: requestUrl,
				message: details.message,
				cause: details.cause,
				code: details.code,
			});
			continue;
		}

		if (response.ok) {
			return;
		}

		// The service answered, so another base URL would not do better.
		const payload = (await response.json().catch(() => null)) as {
			error?: string;
		} | null;
		throw new Error(
			`DB service failed to delete storage for database ${databaseId}: ${payload?.error ?? `HTTP ${String(response.status)}`}`,
		);
	}

	logger.error("DB service storage deletion failed", {
		databaseId,
		configuredDbUrl: process.env.DB_URL ?? null,
		attempts,
	});

	throw new Error(
		`DB service request failed for delete database storage: ${formatAttemptSummary(attempts)}`,
		{
			cause: lastError instanceof Error ? lastError : undefined,
		},
	);
}
