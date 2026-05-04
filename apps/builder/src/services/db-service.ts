import { logger } from "@meetploy/logger";

const DEFAULT_DB_SERVICE_URL = "http://localhost:4004";

interface DbServicePayload {
	databaseId: string;
	organizationId?: string;
	method: "prepare" | "exec";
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
): Promise<T> {
	const url = `${dbServiceUrl}/`;
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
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
		throw new Error(
			`DB service request failed (${payload.method}) for ${payload.databaseId}: HTTP ${String(response.status)} ${response.statusText}: ${errorText}`,
		);
	}

	return (await response.json()) as T;
}

export async function execDatabaseQuery(
	payload: Omit<DbServicePayload, "method" | "params">,
	dbServiceUrl?: string,
): Promise<unknown> {
	logger.info("Executing database SQL", {
		databaseId: payload.databaseId,
		organizationId: payload.organizationId ?? null,
	});

	return await postToDbService(
		{
			...payload,
			method: "exec",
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
