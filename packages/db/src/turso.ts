import { logger } from "@meetploy/logger";

const DEFAULT_TURSO_API_URL = "https://api.turso.tech";
const DEFAULT_TURSO_GROUP_NAME = "default";
const DEFAULT_TURSO_DATABASE_PREFIX = "ploy";
const MAX_TURSO_DATABASE_NAME_LENGTH = 64;
const PITR_RETENTION_OVERRIDE_ENV = "TURSO_PITR_RETENTION_DAYS";
const TURSO_PLAN_CACHE_TTL_MS = 5 * 60 * 1000;

interface TursoDatabaseSeed {
	type: "database";
	name: string;
	timestamp?: string;
}

interface TursoSubscriptionResponse {
	subscription?: {
		name?: string;
		plan?: string;
	};
}

interface TursoOrganizationResponse {
	organization?: {
		plan_id?: string;
	};
}

let tursoPlanCache:
	| {
			expiresAt: number;
			plan: string | null;
	  }
	| undefined;

function trimTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

function readEnvironmentValue(
	key: string,
	options: {
		required?: boolean;
		defaultValue?: string;
	} = {},
): string {
	const value = process.env[key]?.trim();

	if (value && value.length > 0) {
		return value;
	}

	if (options.defaultValue !== undefined) {
		return options.defaultValue;
	}

	if (options.required) {
		throw new Error(`Missing required environment variable: ${key}`);
	}

	return "";
}

async function readResponseText(response: Response): Promise<string> {
	try {
		return await response.text();
	} catch {
		return "";
	}
}

async function fetchTurso<T>(
	path: string,
	options: {
		method?: string;
		body?: unknown;
		allowNotFound?: boolean;
		allowConflict?: boolean;
	} = {},
): Promise<T | null> {
	const apiToken = readEnvironmentValue("TURSO_API_TOKEN", { required: true });
	const apiUrl = trimTrailingSlash(
		readEnvironmentValue("TURSO_API_URL", {
			defaultValue: DEFAULT_TURSO_API_URL,
		}),
	);

	const response = await fetch(`${apiUrl}${path}`, {
		method: options.method ?? "GET",
		headers: {
			Authorization: `Bearer ${apiToken}`,
			"Content-Type": "application/json",
		},
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
	});

	if (options.allowNotFound && response.status === 404) {
		return null;
	}

	if (options.allowConflict && response.status === 409) {
		return null;
	}

	if (!response.ok) {
		const responseText = await readResponseText(response);
		throw new Error(
			`Turso API request failed for ${path}: ${response.status} ${responseText}`,
		);
	}

	const responseText = await readResponseText(response);
	if (!responseText) {
		return null;
	}

	return JSON.parse(responseText) as T;
}

function getTursoOrganizationSlug(): string {
	return readEnvironmentValue("TURSO_ORGANIZATION", { required: true });
}

export function getTursoGroupName(): string {
	return readEnvironmentValue("TURSO_GROUP_NAME", {
		defaultValue: DEFAULT_TURSO_GROUP_NAME,
	});
}

export function getTursoPrimaryLocation(): string {
	return readEnvironmentValue("TURSO_PRIMARY_LOCATION", { required: true });
}

export function getTursoGroupAuthToken(): string {
	return readEnvironmentValue("TURSO_GROUP_AUTH_TOKEN", { required: true });
}

// Read-only group tokens are minted on demand and reused until well before
// they expire. libSQL checks a token's access level for every statement it
// runs, so a request sent with one cannot write, whatever SQL it carries.
const TURSO_READ_ONLY_TOKEN_EXPIRATION = "1d";
const TURSO_READ_ONLY_TOKEN_REUSE_MS = 20 * 60 * 60 * 1000;

let tursoReadOnlyTokenCache:
	| { key: string; expiresAt: number; token: Promise<string> }
	| undefined;

async function mintTursoReadOnlyGroupToken(): Promise<string> {
	const organizationSlug = encodeURIComponent(getTursoOrganizationSlug());
	const groupName = encodeURIComponent(getTursoGroupName());
	const response = await fetchTurso<{ jwt?: unknown }>(
		`/v1/organizations/${organizationSlug}/groups/${groupName}/auth/tokens?expiration=${TURSO_READ_ONLY_TOKEN_EXPIRATION}&authorization=read-only`,
		{ method: "POST" },
	);
	if (typeof response?.jwt !== "string" || response.jwt.length === 0) {
		throw new Error("Turso did not return a read-only group token");
	}
	return response.jwt;
}

/**
 * A group token that can only read. Queries that must not change a database
 * are sent with it, so Turso itself refuses any write. Throws rather than
 * falling back to the full-access token.
 */
export async function getTursoReadOnlyGroupAuthToken(
	now = Date.now(),
): Promise<string> {
	const key = `${getTursoOrganizationSlug()}|${getTursoGroupName()}`;
	const cached = tursoReadOnlyTokenCache;
	if (cached && cached.key === key && cached.expiresAt > now) {
		return await cached.token;
	}

	const token = mintTursoReadOnlyGroupToken();
	const entry = {
		key,
		expiresAt: now + TURSO_READ_ONLY_TOKEN_REUSE_MS,
		token,
	};
	tursoReadOnlyTokenCache = entry;
	try {
		return await token;
	} catch (error) {
		if (tursoReadOnlyTokenCache === entry) {
			tursoReadOnlyTokenCache = undefined;
		}
		throw error;
	}
}

/** Forgets the cached read-only token (for tests). */
export function resetTursoReadOnlyGroupAuthToken(): void {
	tursoReadOnlyTokenCache = undefined;
}

export function getTursoDatabasePrefix(): string {
	return readEnvironmentValue("TURSO_DATABASE_PREFIX", {
		defaultValue: DEFAULT_TURSO_DATABASE_PREFIX,
	});
}

function sanitizeDatabaseNameSegment(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
}

function clampDatabaseName(value: string): string {
	const trimmed = value.slice(0, MAX_TURSO_DATABASE_NAME_LENGTH);
	return trimmed.replace(/-+$/g, "");
}

function buildDatabaseName(parts: string[]): string {
	const normalizedParts = parts
		.map(sanitizeDatabaseNameSegment)
		.filter((part) => part.length > 0);

	const joined = normalizedParts.join("-");
	const clamped = clampDatabaseName(joined);

	if (!clamped) {
		throw new Error("Failed to construct a valid Turso database name");
	}

	return clamped;
}

export function getTursoDatabaseName(tursoCloudId: string): string {
	return buildDatabaseName([getTursoDatabasePrefix(), tursoCloudId]);
}

export function getTursoRestoreDatabaseName(tursoCloudId: string): string {
	return buildDatabaseName([
		getTursoDatabasePrefix(),
		tursoCloudId,
		"restore",
		Date.now().toString(36),
	]);
}

export function getTursoDatabaseHttpUrl(databaseName: string): string {
	const organizationSlug = getTursoOrganizationSlug();
	return `https://${databaseName}-${organizationSlug}.turso.io`;
}

function parsePositiveInteger(value: string | undefined): number | null {
	if (!value) {
		return null;
	}

	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return null;
	}

	return parsed;
}

export function getTursoPitrRetentionDaysForPlan(
	plan: string | null | undefined,
): number | null {
	switch (plan?.trim().toLowerCase()) {
		case "free":
		case "starter":
			return 1;
		case "developer":
			return 10;
		case "scaler":
			return 30;
		case "pro":
		case "enterprise":
			return 90;
		default:
			return null;
	}
}

function getConfiguredTursoPitrRetentionDays(): number | null {
	return parsePositiveInteger(process.env[PITR_RETENTION_OVERRIDE_ENV]);
}

export async function getTursoCurrentPlan(): Promise<string | null> {
	if (tursoPlanCache && tursoPlanCache.expiresAt > Date.now()) {
		return tursoPlanCache.plan;
	}

	const organizationSlug = encodeURIComponent(getTursoOrganizationSlug());
	const subscription = await fetchTurso<TursoSubscriptionResponse>(
		`/v1/organizations/${organizationSlug}/subscription`,
		{
			allowNotFound: true,
		},
	);
	const plan =
		subscription?.subscription?.plan ??
		subscription?.subscription?.name ??
		(
			await fetchTurso<TursoOrganizationResponse>(
				`/v1/organizations/${organizationSlug}`,
			)
		)?.organization?.plan_id ??
		null;

	tursoPlanCache = {
		expiresAt: Date.now() + TURSO_PLAN_CACHE_TTL_MS,
		plan,
	};

	return plan;
}

export async function getTursoPitrRetentionDays(): Promise<number | null> {
	const configuredRetentionDays = getConfiguredTursoPitrRetentionDays();
	if (configuredRetentionDays !== null) {
		return configuredRetentionDays;
	}

	return getTursoPitrRetentionDaysForPlan(await getTursoCurrentPlan());
}

export async function getTursoPitrOldestTimestamp(
	referenceDate: Date = new Date(),
): Promise<Date | null> {
	const retentionDays = await getTursoPitrRetentionDays();
	if (retentionDays === null) {
		return null;
	}

	return new Date(
		referenceDate.getTime() - retentionDays * 24 * 60 * 60 * 1000,
	);
}

async function getTursoGroup(): Promise<unknown | null> {
	const organizationSlug = encodeURIComponent(getTursoOrganizationSlug());
	const groupName = encodeURIComponent(getTursoGroupName());

	return await fetchTurso(
		`/v1/organizations/${organizationSlug}/groups/${groupName}`,
		{
			allowNotFound: true,
		},
	);
}

export async function ensureTursoGroup(): Promise<void> {
	const existingGroup = await getTursoGroup();
	if (existingGroup) {
		return;
	}

	const organizationSlug = encodeURIComponent(getTursoOrganizationSlug());
	await fetchTurso(`/v1/organizations/${organizationSlug}/groups`, {
		method: "POST",
		body: {
			name: getTursoGroupName(),
			location: getTursoPrimaryLocation(),
		},
	});
}

export async function tursoDatabaseExists(
	databaseName: string,
): Promise<boolean> {
	const organizationSlug = encodeURIComponent(getTursoOrganizationSlug());
	const encodedDatabaseName = encodeURIComponent(databaseName);

	const result = await fetchTurso(
		`/v1/organizations/${organizationSlug}/databases/${encodedDatabaseName}`,
		{
			allowNotFound: true,
		},
	);

	return result !== null;
}

export async function createTursoDatabase(options: {
	name: string;
	seed?: TursoDatabaseSeed;
	allowConflict?: boolean;
}): Promise<void> {
	await ensureTursoGroup();

	const organizationSlug = encodeURIComponent(getTursoOrganizationSlug());
	await fetchTurso(`/v1/organizations/${organizationSlug}/databases`, {
		method: "POST",
		body: {
			name: options.name,
			group: getTursoGroupName(),
			...(options.seed ? { seed: options.seed } : {}),
		},
		allowConflict: options.allowConflict,
	});
}

/** How long a newly created database may take to start serving queries. */
export const TURSO_DATABASE_READY_TIMEOUT_MS = 60_000;
const DATABASE_READY_PROBE_TIMEOUT_MS = 10_000;
const DATABASE_READY_MAX_DELAY_MS = 2_000;
// Statuses a database's own hostname returns while Turso is still routing it.
const DATABASE_NOT_READY_STATUSES = new Set([404, 502, 503, 504]);

export interface TursoDatabaseReadinessOptions {
	timeoutMs?: number;
}

class TursoDatabaseProbeError extends Error {}

// Databases this process has seen answer queries, and the waits in flight.
const readyDatabases = new Set<string>();
const pendingDatabases = new Map<string, Promise<void>>();

/** Forgets which databases this process has seen ready (for tests). */
export function resetTursoDatabaseReadiness(): void {
	readyDatabases.clear();
	pendingDatabases.clear();
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

/**
 * Waits until a database answers a read-only query on its own hostname.
 *
 * The Turso API returns as soon as it accepted a create, but the database's
 * hostname can answer 404 for a few seconds after that while Turso routes
 * it. Ploy creates databases lazily on their first query, which on a
 * project's first deploy is the migration itself, so that query would fail.
 * Only `SELECT 1` is retried here, never caller SQL.
 */
export async function waitForTursoDatabaseReady(
	databaseName: string,
	options: TursoDatabaseReadinessOptions = {},
): Promise<void> {
	const timeoutMs = options.timeoutMs ?? TURSO_DATABASE_READY_TIMEOUT_MS;
	const url = `${getTursoDatabaseHttpUrl(databaseName)}/v2/pipeline`;
	const authToken = getTursoGroupAuthToken();
	const startedAt = Date.now();
	const deadline = startedAt + timeoutMs;
	let lastFailure = "no response";

	for (let attempt = 0; ; attempt++) {
		try {
			const response = await fetch(url, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${authToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					requests: [
						{ type: "execute", stmt: { sql: "SELECT 1" } },
						{ type: "close" },
					],
				}),
				// Never let one probe run past the overall deadline.
				signal: AbortSignal.timeout(
					Math.max(
						1_000,
						Math.min(DATABASE_READY_PROBE_TIMEOUT_MS, deadline - Date.now()),
					),
				),
			});
			const responseText = await readResponseText(response);
			if (response.ok) {
				if (attempt > 0) {
					logger.info("Turso database became reachable", {
						databaseName,
						attempts: attempt + 1,
						waitedMs: Date.now() - startedAt,
					});
				}
				return;
			}
			if (!DATABASE_NOT_READY_STATUSES.has(response.status)) {
				throw new TursoDatabaseProbeError(
					`Turso database ${databaseName} rejected its readiness probe: ${response.status} ${responseText.slice(0, 500)}`,
				);
			}
			lastFailure = `HTTP ${response.status}`;
		} catch (error) {
			if (error instanceof TursoDatabaseProbeError) {
				throw error;
			}
			// Connection errors and probe timeouts: the hostname may not
			// resolve or route yet.
			lastFailure = error instanceof Error ? error.message : String(error);
		}

		if (Date.now() >= deadline) {
			logger.warn("Turso database did not become reachable", {
				databaseName,
				attempts: attempt + 1,
				lastFailure,
			});
			throw new Error(
				`Turso database ${databaseName} was created but did not become reachable within ${Math.round(timeoutMs / 1000)}s (last probe: ${lastFailure})`,
			);
		}
		await sleep(
			Math.min(
				250 * 2 ** attempt,
				DATABASE_READY_MAX_DELAY_MS,
				Math.max(0, deadline - Date.now()),
			),
		);
	}
}

export async function ensureTursoDatabase(options: {
	name: string;
	seed?: TursoDatabaseSeed;
	readiness?: TursoDatabaseReadinessOptions;
}): Promise<void> {
	if (readyDatabases.has(options.name)) {
		return;
	}
	// Probing needs the group token; fail before creating anything without it.
	getTursoGroupAuthToken();

	// One wait per database and process: concurrent first queries share it.
	let pending = pendingDatabases.get(options.name);
	if (!pending) {
		pending = (async () => {
			if (!(await tursoDatabaseExists(options.name))) {
				// A 409 here means a concurrent (or prior) request already created
				// the database, which is exactly the state we want.
				await createTursoDatabase({ ...options, allowConflict: true });
			}
			// A database another process just created, or one whose creating
			// request died before it answered, may not serve queries yet either.
			// The first deploy migrates it right away, so return only once it
			// answers; afterwards this process skips the probe.
			await waitForTursoDatabaseReady(options.name, options.readiness);
			readyDatabases.add(options.name);
		})().finally(() => {
			pendingDatabases.delete(options.name);
		});
		pendingDatabases.set(options.name, pending);
	}
	await pending;
}

/** Deletes a Turso database; an already missing database counts as deleted. */
export async function deleteTursoDatabase(databaseName: string): Promise<void> {
	readyDatabases.delete(databaseName);
	const organizationSlug = encodeURIComponent(getTursoOrganizationSlug());
	const encodedDatabaseName = encodeURIComponent(databaseName);

	await fetchTurso(
		`/v1/organizations/${organizationSlug}/databases/${encodedDatabaseName}`,
		{
			method: "DELETE",
			allowNotFound: true,
		},
	);
}
