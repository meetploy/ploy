// Cross-app integration test (worker consumer, handler producer, API reader).
// Kept outside src/ so the worker image build, which only contains the worker
// and its packages, does not compile the other apps.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { redisClient } from "@meetploy/cache";
import { db, eq, sql, tables, DeploymentStatus } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { readRequestLogPage } from "../../api/src/lib/request-diagnostics.js";
import { sendDiagnostic } from "../../handler/src/diagnostics.js";
import {
	startDiagnostics,
	stopDiagnostics,
	persistDiagnostic,
	consumeDiagnosticMessage,
	DIAGNOSTIC_SNAPSHOT_KEY,
} from "../src/diagnostics.js";
import {
	processDiagnosticAggregation,
	processDiagnosticRetention,
	CORRELATION_CURSOR_KEY,
} from "../src/jobs/diagnostic-aggregation.js";

import type { DiagnosticEvent } from "@meetploy/shared";

describe("durable request diagnostics", () => {
	const requestId = crypto.randomUUID();
	let projectId: string;
	let deploymentId: string;
	let organizationId: string;
	function event(overrides: Partial<DiagnosticEvent>): DiagnosticEvent {
		return {
			version: 1,
			requestId,
			eventId: crypto.randomUUID(),
			timestamp: new Date().toISOString(),
			kind: "edge_complete",
			service: "edge",
			phase: "edge",
			code: "none",
			responseSource: "application",
			streamState: "complete",
			status: 500,
			...overrides,
		};
	}
	beforeAll(async () => {
		const [org] = await db
			.insert(tables.organization)
			.values({ name: "Diagnostic fixture" })
			.returning();
		organizationId = org.id;
		const [project] = await db
			.insert(tables.project)
			.values({
				organizationId,
				name: "Diagnostic fixture",
				deploymentUrl: `fixture-${requestId}`,
			})
			.returning();
		projectId = project.id;
		const [deployment] = await db
			.insert(tables.deployment)
			.values({
				projectId,
				status: DeploymentStatus.SUCCESS,
				url: "https://fixture.invalid",
				branch: "main",
				commitSha: "0000000000000000000000000000000000000000",
			})
			.returning();
		deploymentId = deployment.id;
	});
	afterAll(async () => {
		await db.execute(
			sql`delete from request_diagnostic_event where request_id = ${requestId}`,
		);
		await db.execute(
			sql`delete from request_diagnostic where request_id = ${requestId}`,
		);
		if (deploymentId) {
			await db.execute(sql`delete from deployment where id = ${deploymentId}`);
		}
		await db.execute(sql`delete from project where id = ${projectId}`);
		await db.execute(
			sql`delete from organization where id = ${organizationId}`,
		);
		vi.unstubAllEnvs();
	});
	it("acknowledges invalid payloads only after sanitized quarantine", async () => {
		const id = crypto.randomUUID();
		const ack = vi.fn(async () => {
			const row = await db.query.diagnosticDeadLetter.findFirst({
				where: { id: { eq: id } },
			});
			expect(row?.reason).toBe("invalid_or_untrusted_envelope");
			expect(JSON.stringify(row)).not.toContain("secret-payload");
		});
		const nack = vi.fn();
		await consumeDiagnosticMessage({
			id,
			data: Buffer.from('{"body":"secret-payload"}'),
			ack,
			nack,
		});
		expect(ack).toHaveBeenCalledOnce();
		expect(nack).not.toHaveBeenCalled();
		await db.execute(sql`delete from diagnostic_dead_letter where id = ${id}`);
	});
	it("nacks instead of acknowledging a database outage", async () => {
		const insert = vi.spyOn(db, "insert").mockImplementationOnce(() => {
			throw new Error("fixture database outage");
		});
		const ack = vi.fn();
		const nack = vi.fn();
		try {
			await consumeDiagnosticMessage({
				id: crypto.randomUUID(),
				data: Buffer.from("invalid"),
				ack,
				nack,
			});
			expect(ack).not.toHaveBeenCalled();
			expect(nack).toHaveBeenCalledOnce();
		} finally {
			insert.mockRestore();
		}
	});
	it("keeps the edge denominator when evidence exceeds the classification limit", async () => {
		const crowdedRequestId = crypto.randomUUID();
		try {
			await db.insert(tables.requestDiagnosticEvent).values(
				Array.from({ length: 1000 }, () => {
					const evidence = event({
						requestId: crowdedRequestId,
						kind: "dependency_failure",
						service: "db",
					});
					return {
						id: evidence.eventId,
						requestId: crowdedRequestId,
						event: evidence,
					};
				}),
			);
			await persistDiagnostic(event({ requestId: crowdedRequestId }));
			const summary = await db.query.requestDiagnostic.findFirst({
				where: { requestId: { eq: crowdedRequestId } },
			});
			expect(summary).toMatchObject({
				edgeObserved: true,
				statusCode: 500,
				failed: true,
				attribution: {
					confidence: "unknown",
					missingEvidenceReasons: ["evidence_limit"],
				},
			});
		} finally {
			await db.execute(
				sql`delete from request_diagnostic_event where request_id = ${crowdedRequestId}`,
			);
			await db.execute(
				sql`delete from request_diagnostic where request_id = ${crowdedRequestId}`,
			);
		}
	});
	it("keeps status-zero evidence without presenting it as an HTTP status", async () => {
		const incompleteRequestId = crypto.randomUUID();
		try {
			await persistDiagnostic(
				event({
					requestId: incompleteRequestId,
					status: 0,
					streamState: "incomplete",
				}),
			);
			const summary = await db.query.requestDiagnostic.findFirst({
				where: { requestId: { eq: incompleteRequestId } },
			});
			expect(summary).toMatchObject({
				statusCode: null,
				edgeObserved: true,
				attribution: { confidence: "unknown", missingEvidence: true },
			});
		} finally {
			await db.execute(
				sql`delete from request_diagnostic_event where request_id = ${incompleteRequestId}`,
			);
			await db.execute(
				sql`delete from request_diagnostic where request_id = ${incompleteRequestId}`,
			);
		}
	});
	it("deduplicates redelivery and late scope without adding billable records", async () => {
		const terminal = event({ eventId: `edge-${requestId}` });
		await Promise.all([
			persistDiagnostic(terminal),
			persistDiagnostic(terminal),
		]);
		let summary = await db.query.requestDiagnostic.findFirst({
			where: { requestId: { eq: requestId } },
		});
		expect(summary?.projectId).toBeNull();
		await persistDiagnostic(
			event({
				kind: "scope",
				service: "handler",
				organizationId,
				projectId,
				deploymentId,
			}),
		);
		summary = await db.query.requestDiagnostic.findFirst({
			where: { requestId: { eq: requestId } },
		});
		expect(summary).toMatchObject({
			projectId,
			deploymentId,
			statusCode: 500,
			failed: true,
			attribution: { confidence: "unknown", category: "application_response" },
		});
		const rows = await db.query.requestDiagnosticEvent.findMany({
			where: { requestId: { eq: requestId } },
		});
		expect(rows).toHaveLength(2);
		expect(
			await db.query.requestLog.findMany({
				where: { requestId: { eq: requestId } },
			}),
		).toHaveLength(0);
	});
	it("does not attribute another tenant's dependency failure", async () => {
		await persistDiagnostic(
			event({
				kind: "dependency_failure",
				service: "db",
				organizationId: "another-tenant",
				code: "timeout",
			}),
		);
		const summary = await db.query.requestDiagnostic.findFirst({
			where: { requestId: { eq: requestId } },
		});
		expect(summary?.attribution.category).toBe("application_response");
	});
	it("merges diagnostic-only failures with late normal logs and isolates projects", async () => {
		vi.stubEnv("PLOY_DIAGNOSTICS_UI_ENABLED", "true");
		const options = {
			projectId,
			deploymentIds: [deploymentId],
			since: new Date(Date.now() - 60000),
			limit: 50,
			ascending: false,
		};
		const before = await readRequestLogPage(options);
		expect(before.logs).toHaveLength(1);
		expect(before.logs[0].path).toBeNull();
		expect(
			(
				await readRequestLogPage({
					...options,
					projectId: "other-project",
					deploymentIds: [],
				})
			).logs,
		).toHaveLength(0);
		const [normal] = await db
			.insert(tables.requestLog)
			.values({
				deploymentId,
				requestId,
				method: "GET",
				path: "/fixture",
				url: "https://fixture.invalid/fixture",
				headers: {},
				statusCode: 500,
				timestamp: new Date(),
			})
			.returning();
		try {
			await db
				.insert(tables.requestLogCorrelation)
				.values({ requestId, requestLogId: normal.id });
			const after = await readRequestLogPage(options);
			expect(after.logs).toHaveLength(1);
			expect(after.logs[0]).toMatchObject({
				id: normal.id,
				path: "/fixture",
				attribution: { confidence: "unknown" },
			});
		} finally {
			await db.execute(
				sql`delete from request_log_correlation where request_id = ${requestId}`,
			);
			await db.execute(sql`delete from request_log where id = ${normal.id}`);
		}
	});
	it("updates the same summary when scoped evidence arrives", async () => {
		await persistDiagnostic(
			event({
				kind: "dependency_failure",
				service: "db",
				organizationId,
				code: "timeout",
			}),
		);
		const summaries = await db.query.requestDiagnostic.findMany({
			where: { requestId: { eq: requestId } },
		});
		expect(summaries).toHaveLength(1);
		expect(summaries[0].attribution).toMatchObject({
			category: "platform_dependency",
			confidence: "suspected",
		});
	});
	it("sweeps correlation links whose request log is gone", async () => {
		const [live] = await db
			.insert(tables.requestLog)
			.values({
				deploymentId,
				method: "GET",
				path: "/live",
				url: "https://fixture.invalid/live",
				headers: {},
				timestamp: new Date(),
			})
			.returning();
		const linked = crypto.randomUUID();
		const orphaned = crypto.randomUUID();
		const expired = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);
		await db.insert(tables.requestLogCorrelation).values([
			{ requestId: linked, requestLogId: live.id, createdAt: expired },
			{
				requestId: orphaned,
				requestLogId: "missing-request-log",
				createdAt: expired,
			},
		]);
		try {
			await redisClient.del(CORRELATION_CURSOR_KEY);
			await processDiagnosticRetention();
			const remaining = await db.query.requestLogCorrelation.findMany({
				where: { requestId: { in: [linked, orphaned] } },
				columns: { requestId: true },
			});
			expect(remaining.map((row) => row.requestId)).toEqual([linked]);
		} finally {
			await db.execute(
				sql`delete from request_log_correlation where request_id in (${linked}, ${orphaned})`,
			);
			await db.execute(sql`delete from request_log where id = ${live.id}`);
		}
	});
	it("exports reconciled bounded metrics and removes retained evidence", async () => {
		vi.stubEnv("PLOY_DIAGNOSTICS_ENABLED", "true");
		await redisClient.del(DIAGNOSTIC_SNAPSHOT_KEY);
		await processDiagnosticAggregation();
		const snapshot = await redisClient.get(DIAGNOSTIC_SNAPSHOT_KEY);
		expect(snapshot).toContain(
			'ploy_diagnostic_requests_total_window{window="5m"}',
		);
		expect(snapshot).toContain('category="platform_dependency"');
		expect(snapshot).not.toContain(requestId);
		expect(snapshot).not.toContain(projectId);
		await db.execute(
			sql`update request_diagnostic set timestamp = now() - interval '4 days' where request_id = ${requestId}`,
		);
		// An organization's retention override outlives the Free plan default.
		await db
			.update(tables.organization)
			.set({ logRetentionDays: 10 })
			.where(eq(tables.organization.id, organizationId));
		await processDiagnosticRetention();
		expect(
			await db.query.requestDiagnostic.findFirst({
				where: { requestId: { eq: requestId } },
			}),
		).toBeDefined();
		await db
			.update(tables.organization)
			.set({ logRetentionDays: null })
			.where(eq(tables.organization.id, organizationId));
		await processDiagnosticRetention();
		expect(
			await db.query.requestDiagnostic.findFirst({
				where: { requestId: { eq: requestId } },
			}),
		).toBeUndefined();
		expect(
			await db.query.requestDiagnosticEvent.findMany({
				where: { requestId: { eq: requestId } },
			}),
		).toHaveLength(0);
	});
	it("delivers private handler events through the collector, consumer and customer API", async () => {
		vi.stubEnv("PLOY_DIAGNOSTICS_ENABLED", "true");
		vi.stubEnv("PLOY_DIAGNOSTICS_UI_ENABLED", "true");
		vi.stubEnv("PLOY_DIAGNOSTICS_SUBSCRIPTION", "");
		vi.stubEnv("PLOY_DIAGNOSTICS_LISTEN_PORT", "19191");
		vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture");
		const logged = vi.spyOn(logger, "info").mockImplementation(() => {});
		try {
			await startDiagnostics();
			await sendDiagnostic(
				{
					PLOY_DIAGNOSTICS_ENABLED: "true",
					diagnostics: {
						fetch: (_url, init) =>
							fetch("http://127.0.0.1:19191/diagnostics", init),
					},
				},
				event({
					kind: "scope",
					service: "handler",
					projectId,
					organizationId,
					deploymentId,
				}),
			);
			const payload = logged.mock.calls.find(
				(call) => call[0] === "Request diagnostic",
			)?.[1];
			expect(payload).toMatchObject({ diagnosticCollector: true });
			const envelope = {
				timestamp: new Date().toISOString(),
				insertId: crypto.randomUUID(),
				logName: "fixture",
				resource: {
					type: "k8s_container",
					labels: {
						project_id: "fixture",
						namespace_name: "default",
						container_name: "ploy-worker",
					},
				},
				labels: { "k8s-pod/app": "ploy-worker" },
				jsonPayload: payload,
			};
			const ack = vi.fn();
			const nack = vi.fn();
			await consumeDiagnosticMessage({
				id: crypto.randomUUID(),
				data: Buffer.from(JSON.stringify(envelope)),
				ack,
				nack,
			});
			expect(ack).toHaveBeenCalledOnce();
			expect(nack).not.toHaveBeenCalled();
			await persistDiagnostic(event({}));
			const page = await readRequestLogPage({
				projectId,
				deploymentIds: [deploymentId],
				since: null,
				limit: 20,
				ascending: false,
			});
			expect(page.logs).toHaveLength(1);
			expect(page.logs[0]).toMatchObject({
				requestId,
				attribution: {
					category: "application_response",
					confidence: "unknown",
				},
			});
		} finally {
			await stopDiagnostics();
			logged.mockRestore();
		}
	});
});
