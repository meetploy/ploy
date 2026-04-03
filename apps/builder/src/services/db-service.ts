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
	const response = await fetch(`${dbServiceUrl}/`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});

	if (!response.ok) {
		const errorText = await response.text();
		throw new Error(
			`DB service request failed (${payload.method}) for ${payload.databaseId}: ${errorText}`,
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
