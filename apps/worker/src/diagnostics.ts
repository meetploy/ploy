import { createServer } from "node:http";

import { Duration, PubSub } from "@google-cloud/pubsub";

import { redisClient } from "@meetploy/cache";
import { db, sql, tables, withStatementTimeout } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import { classifyRequest, parseDiagnosticEvent } from "@meetploy/shared";

import { parseDiagnosticLog } from "./diagnostic-log.js";
import { Semaphore } from "./utils/semaphore.js";

import type { Message, Subscription } from "@google-cloud/pubsub";
import type { DiagnosticEvent } from "@meetploy/shared";

export const DIAGNOSTIC_SNAPSHOT_KEY = "diagnostics:metrics:v1";

// Not PLOY_DIAGNOSTICS_PORT: Kubernetes injects that name as a service link
// (`tcp://<ip>:9191`) for the `ploy-diagnostics` Service.
export function diagnosticsListenPort(
	value = process.env.PLOY_DIAGNOSTICS_LISTEN_PORT,
): number {
	if (!value) {
		return 9191;
	}
	const port = Number(value);
	if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
		throw new Error(`Invalid PLOY_DIAGNOSTICS_LISTEN_PORT: ${value}`);
	}
	return port;
}
let subscription: Subscription | undefined;
let pubsub: PubSub | undefined;
let server: ReturnType<typeof createServer> | undefined;
/**
 * Messages stored at the same time. Each one holds a database connection for a
 * whole transaction, and they arrive in bursts that Pub/Sub's flow control does
 * not cap, so without a limit one burst takes every connection of the pool.
 */
const MAX_CONCURRENT_MESSAGES = 3;
const messageSlots = new Semaphore(MAX_CONCURRENT_MESSAGES);
/** Messages that wait for a slot. */
const waiting = new Set<Message>();
let stopping = false;
/**
 * What the messages in progress may take of the 15 seconds the worker has to
 * stop. After that they are given back like the waiting ones; storing a message
 * twice changes nothing.
 */
const STOP_TIMEOUT_MS = 8_000;

export async function persistDiagnostic(event: DiagnosticEvent): Promise<void> {
	await withStatementTimeout(10000, async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${event.requestId}, 0))`,
		);
		const inserted = await tx
			.insert(tables.requestDiagnosticEvent)
			.values({ id: event.eventId, requestId: event.requestId, event })
			.onConflictDoNothing()
			.returning({ id: tables.requestDiagnosticEvent.id });
		if (!inserted.length) {
			return;
		}
		const rows = await tx.query.requestDiagnosticEvent.findMany({
			where: { requestId: { eq: event.requestId } },
			orderBy: { createdAt: "asc" },
			limit: 1000,
		});
		const events = rows.map((row) => row.event);
		if (rows.length === 1000) {
			const terminal = await tx.execute<{ event: DiagnosticEvent }>(
				sql`select event from request_diagnostic_event where request_id = ${event.requestId} and event->>'kind' = 'edge_complete' order by event->>'timestamp' desc, id desc limit 1`,
			);
			const latest = terminal.rows[0]?.event;
			if (latest && !events.some((item) => item.eventId === latest.eventId)) {
				events.push(latest);
			}
		}
		const scopes = events.filter(
			(e) =>
				e.kind === "scope" && e.projectId && e.organizationId && e.deploymentId,
		);
		const projects = new Set(
			scopes.map((e) => `${e.organizationId}:${e.projectId}`),
		);
		const scope = projects.size === 1 ? scopes[0] : undefined;
		const deploymentIds = new Set(scopes.map((e) => e.deploymentId));
		let verifiedScope:
			| { organizationId: string; projectId: string; deploymentId?: string }
			| undefined;
		if (scope?.deploymentId) {
			const deployment = await tx.query.deployment.findFirst({
				where: { id: { eq: scope.deploymentId } },
				columns: { id: true, projectId: true },
				with: {
					project: {
						columns: { id: true, organizationId: true, status: true },
						with: { organization: { columns: { id: true, status: true } } },
					},
				},
			});
			if (
				deployment?.project &&
				deployment.projectId === scope.projectId &&
				deployment.project.organizationId === scope.organizationId &&
				deployment.project.status !== "deleted" &&
				deployment.project.organization?.status !== "deleted"
			) {
				verifiedScope = {
					organizationId: scope.organizationId,
					projectId: scope.projectId,
					deploymentId:
						deploymentIds.size === 1 ? scope.deploymentId : undefined,
				};
			}
		}
		const attribution = classifyRequest(
			events.filter(
				(e) =>
					e.service === "edge" ||
					e.service === "handler" ||
					(verifiedScope && e.organizationId === verifiedScope.organizationId),
			),
		);
		if (rows.length === 1000 || projects.size > 1) {
			attribution.missingEvidence = true;
			attribution.confidence = "unknown";
			attribution.category = "unknown";
			attribution.missingEvidenceReasons = [
				...(attribution.missingEvidenceReasons ?? []),
				rows.length === 1000 ? "evidence_limit" : "conflicting_evidence",
			];
			attribution.service = null;
			attribution.code = "unknown";
		}
		const terminal = events
			.filter((e) => e.kind === "edge_complete")
			.sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
		const summary = {
			updatedAt: new Date(),
			timestamp: new Date(terminal?.timestamp ?? events[0].timestamp),
			organizationId: verifiedScope?.organizationId ?? null,
			projectId: verifiedScope?.projectId ?? null,
			deploymentId: verifiedScope?.deploymentId ?? null,
			statusCode: terminal?.status || null,
			edgeObserved: !!terminal,
			failed:
				(terminal?.status ?? 0) >= 500 ||
				attribution.streamState === "incomplete",
			attribution,
		};
		await tx
			.insert(tables.requestDiagnostic)
			.values({ requestId: event.requestId, ...summary })
			.onConflictDoUpdate({
				target: tables.requestDiagnostic.requestId,
				set: summary,
			});
	});
}
export async function consumeDiagnosticMessage(
	message: Pick<Message, "id" | "data" | "ack" | "nack">,
): Promise<void> {
	try {
		let event: DiagnosticEvent | null = null;
		try {
			if (message.data.byteLength <= 262144) {
				event = parseDiagnosticLog(
					JSON.parse(message.data.toString()),
					process.env.GOOGLE_CLOUD_PROJECT ?? "",
				);
			}
		} catch {
			/* Invalid envelopes are quarantined without their payload. */
		}
		if (event) {
			await persistDiagnostic(event);
		} else {
			await db
				.insert(tables.diagnosticDeadLetter)
				.values({ id: message.id, reason: "invalid_or_untrusted_envelope" })
				.onConflictDoNothing();
		}
		message.ack();
	} catch {
		message.nack();
		logger.warn("Diagnostic persistence failed; delivery will retry");
	}
}

async function consumeInTurn(message: Message): Promise<void> {
	if (stopping) {
		message.nack();
		return;
	}
	waiting.add(message);
	await messageSlots.acquire();
	try {
		// Not waiting any more: the worker stops and has given it back.
		if (waiting.delete(message)) {
			await consumeDiagnosticMessage(message);
		}
	} finally {
		messageSlots.release();
	}
}

export async function startDiagnostics(): Promise<void> {
	if (process.env.PLOY_DIAGNOSTICS_ENABLED !== "true") {
		return;
	}
	server = createServer((req, res) => {
		const work = (async () => {
			if (req.method === "GET" && req.url === "/metrics") {
				const snapshot = await redisClient.get(DIAGNOSTIC_SNAPSHOT_KEY);
				res.writeHead(snapshot ? 200 : 503, {
					"Content-Type": "text/plain; version=0.0.4",
				});
				res.end(snapshot ?? "");
				return;
			}
			if (req.method !== "POST" || req.url !== "/diagnostics") {
				res.writeHead(404);
				res.end();
				return;
			}
			let size = 0;
			const chunks: Buffer[] = [];
			for await (const chunk of req) {
				const bytes = Buffer.from(chunk as Uint8Array);
				size += bytes.length;
				if (size > 8192) {
					res.writeHead(413);
					res.end();
					return;
				}
				chunks.push(bytes);
			}
			let event: DiagnosticEvent | null = null;
			try {
				event = parseDiagnosticEvent(
					JSON.parse(Buffer.concat(chunks).toString()),
				);
			} catch {
				/* Reject malformed input. */
			}
			if (
				!event ||
				event.service !== "handler" ||
				![
					"scope",
					"platform_failure",
					"application_exception",
					"dependency_failure",
				].includes(event.kind)
			) {
				res.writeHead(400);
				res.end();
				return;
			}
			logger.info("Request diagnostic", {
				diagnosticCollector: true,
				diagnostic: event,
			});
			res.writeHead(204);
			res.end();
		})();
		void work.catch(() => {
			if (!res.headersSent) {
				res.writeHead(503);
			}
			res.end();
		});
	});
	server.requestTimeout = 2000;
	server.headersTimeout = 2000;
	server.keepAliveTimeout = 1000;
	await new Promise<void>((resolve, reject) => {
		server!.once("error", reject);
		server!.listen(diagnosticsListenPort(), "0.0.0.0", resolve);
	});
	if (process.env.PLOY_DIAGNOSTICS_SUBSCRIPTION) {
		stopping = false;
		pubsub = new PubSub();
		subscription = pubsub.subscription(
			process.env.PLOY_DIAGNOSTICS_SUBSCRIPTION,
			{
				flowControl: { maxMessages: 20 },
				// The default gives back the messages in progress too, and ignores
				// that they are acknowledged a moment later.
				closeOptions: {
					behavior: "WAIT",
					timeout: Duration.from({ milliseconds: STOP_TIMEOUT_MS }),
				},
			},
		);
		subscription.on("message", (message: Message) => {
			void consumeInTurn(message);
		});
		subscription.on("error", () =>
			logger.warn("Diagnostic subscription unavailable"),
		);
	}
}

/**
 * Gives the waiting messages back at once, so that another worker gets them,
 * and lets those in progress finish. Never throws.
 */
export async function stopDiagnosticMessages(): Promise<void> {
	stopping = true;
	for (const message of waiting) {
		message.nack();
	}
	waiting.clear();
	try {
		await subscription?.close();
		await pubsub?.close();
	} catch {
		logger.warn("Diagnostic subscription did not close cleanly");
	}
	subscription = undefined;
	pubsub = undefined;
}

export async function stopDiagnostics(): Promise<void> {
	await stopDiagnosticMessages();
	if (server) {
		server.closeIdleConnections();
		await new Promise<void>((resolve) => server!.close(() => resolve()));
	}
}
