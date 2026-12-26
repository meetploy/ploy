import { logger } from "@meetploy/logger";

import { redisClient } from "./redis.js";

/**
 * Redis hash holding the kill switches for the background processes the worker
 * runs. A missing field means "enabled", so an empty hash is the normal state
 * and nothing has to be seeded.
 */
export const WORKER_PROCESS_TOGGLES_KEY = "worker:process-toggles";

/**
 * How long a fetched toggle snapshot is trusted before Redis is consulted
 * again. The worker checks the toggles on every loop iteration, so this bounds
 * the extra Redis traffic while keeping the delay between flipping a switch in
 * the admin dashboard and the worker reacting to roughly five seconds.
 */
export const WORKER_PROCESS_TOGGLES_TTL_MS = 5000;

export type WorkerProcessKind = "job" | "processor";

export interface WorkerProcess {
	id: string;
	label: string;
	description: string;
	kind: WorkerProcessKind;
}

/**
 * Every background process that can be disabled at runtime. Job ids match the
 * `name` of the entries in the worker's job registry, processor ids match the
 * queue processor they gate.
 */
export const WORKER_PROCESSES = [
	{
		id: "diagnostic-aggregation",
		label: "Request attribution metrics",
		description: "Aggregates deduplicated request diagnostics.",
		kind: "job",
	},
	{
		id: "diagnostic-retention",
		label: "Diagnostic retention",
		description: "Deletes expired diagnostic evidence.",
		kind: "job",
	},
	{
		id: "billing",
		label: "Billing",
		description:
			"Bills request, live, internal and database usage logs and deducts organization credits.",
		kind: "job",
	},
	{
		id: "insights-aggregation",
		label: "Query insights aggregation",
		description:
			"Aggregates database query insights and plan samples into hourly rollups.",
		kind: "job",
	},
	{
		id: "analytics-aggregation",
		label: "Analytics aggregation",
		description: "Aggregates project request analytics into hourly buckets.",
		kind: "job",
	},
	{
		id: "email-domains",
		label: "Email domain checks",
		description:
			"Re-checks email sending domains with the provider until they verify, and verified ones every few hours.",
		kind: "job",
	},
	{
		id: "email-delivery-notifications",
		label: "Email failure notifications",
		description:
			"Sends rate-limited SES delivery-failure reports and owner alerts.",
		kind: "job",
	},
	{
		id: "auth-hooks",
		label: "Auth hook delivery",
		description:
			"Retries Ploy Auth after hooks that could not be delivered, for up to about two days.",
		kind: "job",
	},
	{
		id: "email-inbound",
		label: "Inbound email delivery",
		description:
			"Delivers received email to the email() handler of the project's production deployment, with retries.",
		kind: "job",
	},
	{
		id: "email-dmarc-reports",
		label: "DMARC report processing",
		description:
			"Reads DMARC aggregate reports received at email domains' report addresses into the database.",
		kind: "job",
	},
	{
		id: "email-dmarc-retention",
		label: "DMARC report retention",
		description: "Deletes DMARC aggregate reports older than 90 days.",
		kind: "job",
	},
	{
		id: "error-alerts",
		label: "Error alerts",
		description:
			"Detects new error issues in projects with alerts enabled and sends rate-limited alert emails.",
		kind: "job",
	},
	{
		id: "log-retention",
		label: "Log retention",
		description: "Deletes logs that fall outside the configured retention.",
		kind: "job",
	},
	{
		id: "request-logs-cleanup",
		label: "Request logs cleanup",
		description:
			"Deletes the stored request data of projects that turned their request logs off.",
		kind: "job",
	},
	{
		id: "edge-tls-issuance",
		label: "Edge certificate issuance",
		description:
			"Checks custom domain DNS and asks Caddy to issue or renew their certificates (edge TLS worker only).",
		kind: "job",
	},
	{
		id: "edge-tls-sync",
		label: "Edge certificate sync",
		description:
			"Uploads Caddy's certificates to the Google load balancer certificate map (edge TLS worker only).",
		kind: "job",
	},
	{
		id: "dns-sync",
		label: "DNS zone sync",
		description:
			"Reconciles Ploy-managed DNS records into the authoritative DNS zone.",
		kind: "job",
	},
	{
		id: "dns-delegation",
		label: "DNS delegation check",
		description:
			"Verifies managed-zone domains once their nameservers point at Ploy.",
		kind: "job",
	},
	{
		id: "dns-nameservers",
		label: "Branded nameserver addresses",
		description:
			"Keeps the branded nameserver hosts pointed at the addresses of their Google Cloud DNS twins.",
		kind: "job",
	},
	{
		id: "live-log-queue",
		label: "Live log queue",
		description:
			"Consumes the live log Redis stream and writes runtime logs to the database.",
		kind: "processor",
	},
	{
		id: "request-log-queue",
		label: "Request log queue",
		description:
			"Consumes the request log Redis stream and writes request logs to the database.",
		kind: "processor",
	},
	{
		id: "db-usage-log-queue",
		label: "Database usage log queue",
		description:
			"Consumes the database usage Redis stream and writes usage logs to the database.",
		kind: "processor",
	},
] as const satisfies readonly WorkerProcess[];

export type WorkerProcessId = (typeof WORKER_PROCESSES)[number]["id"];

export type WorkerProcessToggles = Record<WorkerProcessId, boolean>;

const WORKER_PROCESS_IDS = WORKER_PROCESSES.map(
	(process) => process.id,
) as readonly WorkerProcessId[];

export function isWorkerProcessId(value: string): value is WorkerProcessId {
	return (WORKER_PROCESS_IDS as readonly string[]).includes(value);
}

function allEnabled(): WorkerProcessToggles {
	return Object.fromEntries(
		WORKER_PROCESS_IDS.map((id) => [id, true]),
	) as WorkerProcessToggles;
}

let cachedToggles: WorkerProcessToggles | null = null;
let cachedAt = 0;
let inflight: Promise<WorkerProcessToggles> | null = null;

/**
 * Drops the local snapshot so the next read goes back to Redis. Called after a
 * write so the writing process observes its own change immediately.
 */
export function clearWorkerProcessTogglesCache(): void {
	cachedToggles = null;
	cachedAt = 0;
}

async function fetchToggles(): Promise<WorkerProcessToggles> {
	const toggles = allEnabled();

	try {
		const stored = await redisClient.hgetall(WORKER_PROCESS_TOGGLES_KEY);

		for (const [id, value] of Object.entries(stored)) {
			if (isWorkerProcessId(id)) {
				toggles[id] = value !== "0";
			}
		}

		cachedToggles = toggles;
		cachedAt = Date.now();
		return toggles;
	} catch (error) {
		// Fail open: a Redis hiccup must not silently stop background work. Reuse
		// the last known snapshot if there is one so a disabled process stays
		// disabled while Redis is unavailable.
		logger.error(
			"Failed to read worker process toggles",
			error instanceof Error ? error : new Error(String(error)),
		);
		return cachedToggles ?? toggles;
	}
}

/**
 * Returns the enabled state of every toggleable process, cached for
 * {@link WORKER_PROCESS_TOGGLES_TTL_MS}.
 */
export async function getWorkerProcessToggles(): Promise<WorkerProcessToggles> {
	if (cachedToggles && Date.now() - cachedAt < WORKER_PROCESS_TOGGLES_TTL_MS) {
		return cachedToggles;
	}

	inflight ??= fetchToggles().finally(() => {
		inflight = null;
	});

	return await inflight;
}

export async function isWorkerProcessEnabled(
	id: WorkerProcessId,
): Promise<boolean> {
	const toggles = await getWorkerProcessToggles();
	return toggles[id];
}

export async function setWorkerProcessEnabled(
	id: WorkerProcessId,
	enabled: boolean,
): Promise<void> {
	await redisClient.hset(WORKER_PROCESS_TOGGLES_KEY, id, enabled ? "1" : "0");
	clearWorkerProcessTogglesCache();

	logger.info("Worker process toggle updated", { process: id, enabled });
}
