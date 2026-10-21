import { z } from "zod";

import { db, sql } from "@meetploy/db";
import {
	diagnosticCodes,
	missingEvidenceReasons,
	diagnosticServices,
	failureCategories,
	responseSources,
	WORKER_JOB_KINDS,
} from "@meetploy/shared";

import type {
	DiagnosticEvent,
	RequestAttribution,
	WorkerJobKind,
} from "@meetploy/shared";

export const attributionSchema = z.object({
	version: z.literal(1),
	responseSource: z.enum(responseSources),
	category: z.enum(failureCategories),
	confidence: z.enum(["confirmed", "suspected", "unknown"]),
	service: z.enum(diagnosticServices).nullable(),
	code: z.enum(diagnosticCodes),
	evidenceIds: z.array(z.string()),
	missingEvidence: z.boolean(),
	missingEvidenceReasons: z.array(z.enum(missingEvidenceReasons)).optional(),
	streamState: z.enum(["unknown", "complete", "incomplete"]),
});
export const diagnosticTimelineSchema = z.array(
	z.object({
		eventId: z.string(),
		timestamp: z.string(),
		service: z.enum(diagnosticServices),
		code: z.enum(diagnosticCodes),
	}),
);
export interface RequestDiagnosticFields {
	requestId: string | null;
	attribution: RequestAttribution | null;
	diagnosticTimeline: Pick<
		DiagnosticEvent,
		"eventId" | "timestamp" | "service" | "code"
	>[];
}
export async function annotateRequestLogs<
	T extends { requestId: string | null },
>(logs: T[], projectId: string): Promise<(T & RequestDiagnosticFields)[]> {
	const ids = logs.flatMap((log) => (log.requestId ? [log.requestId] : []));
	if (process.env.PLOY_DIAGNOSTICS_UI_ENABLED !== "true" || !ids.length) {
		return logs.map((log) => ({
			...log,
			attribution: null,
			diagnosticTimeline: [],
		}));
	}
	const summaries = await db.query.requestDiagnostic.findMany({
		where: { projectId: { eq: projectId }, requestId: { in: ids } },
	});
	const safeIds = summaries.map((row) => row.requestId);
	const events = safeIds.length
		? await db.query.requestDiagnosticEvent.findMany({
				where: { requestId: { in: safeIds } },
				limit: Math.min(safeIds.length * 20, 2000),
				orderBy: { createdAt: "asc" },
			})
		: [];
	const byId = new Map(summaries.map((row) => [row.requestId, row]));
	return logs.map((log) => {
		const summary = log.requestId ? byId.get(log.requestId) : undefined;
		return {
			...log,
			...(summary?.edgeObserved ? { statusCode: summary.statusCode } : {}),
			attribution: summary?.attribution ?? null,
			diagnosticTimeline: events
				.filter(
					(row) =>
						row.requestId === log.requestId &&
						(row.event.service === "edge" ||
							row.event.service === "handler" ||
							row.event.organizationId === summary?.organizationId),
				)
				.slice(0, 20)
				.map(({ event }) => ({
					eventId: event.eventId,
					timestamp: event.timestamp,
					service: event.service,
					code: event.code,
				})),
		};
	});
}

interface RequestRow extends Record<string, unknown> {
	id: string;
	createdAt: Date;
	timestamp: Date;
	deploymentId: string | null;
	method: string | null;
	path: string | null;
	url: string | null;
	statusCode: number | null;
	clientIp: string | null;
	wallTime: number | null;
	cpuTime: number | null;
	outcome: string | null;
	responseContentType: string | null;
	origin: string | null;
	requestSize: number | null;
	responseSize: number | null;
	traceId: string | null;
	requestId: string | null;
	callerDeploymentId: string | null;
	trigger: WorkerJobKind | null;
	total: string;
}

export const requestCallerSchema = z.object({
	deploymentId: z.string(),
	projectId: z.string().nullable(),
	projectName: z.string().nullable(),
});

export type RequestCaller = z.infer<typeof requestCallerSchema>;

export const requestTriggerSchema = z.enum(WORKER_JOB_KINDS);

/**
 * Names the deployment that invoked each request through a service binding.
 * Only callers in the viewed project's organization are named, so a project
 * since moved to another organization is not disclosed.
 */
async function annotateCallers<T extends { callerDeploymentId: string | null }>(
	logs: T[],
	projectId: string,
): Promise<(T & { caller: RequestCaller | null })[]> {
	const ids = [
		...new Set(
			logs.flatMap((log) =>
				log.callerDeploymentId ? [log.callerDeploymentId] : [],
			),
		),
	];
	const callers = new Map<string, RequestCaller>();
	if (ids.length) {
		const project = await db.query.project.findFirst({
			where: { id: { eq: projectId } },
			columns: { organizationId: true },
		});
		const deployments = await db.query.deployment.findMany({
			where: { id: { in: ids } },
			columns: { id: true },
			with: {
				project: { columns: { id: true, name: true, organizationId: true } },
			},
		});
		for (const deployment of deployments) {
			if (
				deployment.project &&
				deployment.project.organizationId === project?.organizationId
			) {
				callers.set(deployment.id, {
					deploymentId: deployment.id,
					projectId: deployment.project.id,
					projectName: deployment.project.name,
				});
			}
		}
	}
	return logs.map((log) => ({
		...log,
		caller: log.callerDeploymentId
			? (callers.get(log.callerDeploymentId) ?? {
					deploymentId: log.callerDeploymentId,
					projectId: null,
					projectName: null,
				})
			: null,
	}));
}
export async function readRequestLogPage(options: {
	projectId: string;
	deploymentIds: string[];
	deploymentId?: string;
	since: Date | null | undefined;
	traceId?: string;
	limit: number;
	ascending: boolean;
}) {
	const { projectId, deploymentIds, deploymentId, traceId, limit, ascending } =
		options;
	const since = options.since?.toISOString() ?? null;
	const deploymentArray = sql`array[${sql.join(
		deploymentIds.map((id) => sql`${id}`),
		sql`, `,
	)}]::text[]`;
	const selectedArray = deploymentId
		? sql`array[${deploymentId}]::text[]`
		: deploymentArray;
	const enabled = process.env.PLOY_DIAGNOSTICS_UI_ENABLED === "true";
	if (!enabled) {
		const logs = await db.query.requestLog.findMany({
			where: {
				deploymentId: { in: deploymentId ? [deploymentId] : deploymentIds },
				...(options.since ? { timestamp: { gte: options.since } } : {}),
				...(traceId ? { traceId: { eq: traceId } } : {}),
			},
			orderBy: { timestamp: ascending ? "asc" : "desc" },
			limit,
		});
		const count = await db.execute<{ total: string }>(
			sql`select count(*)::text as total from request_log r where r.deployment_id = any(${selectedArray}) and (${since}::timestamp is null or r.timestamp >= ${since}) and (${traceId ?? null}::text is null or r.trace_id = ${traceId ?? null})`,
		);
		return {
			logs: await annotateCallers(
				await annotateRequestLogs(ascending ? logs : logs.reverse(), projectId),
				projectId,
			),
			total: Number(count.rows[0]?.total ?? 0),
		};
	}
	const result = await db.execute<RequestRow>(sql`
		with candidates as (
			select r.id, r.created_at, r.timestamp, r.deployment_id, r.method, r.path, r.url, r.status_code, r.client_ip, r.wall_time, r.cpu_time, r.outcome, r.response_content_type, r.origin, r.request_size, r.response_size, r.trace_id, r.request_id, r.caller_deployment_id, r.trigger
			from request_log r where r.deployment_id = any(${selectedArray})
			and (${since}::timestamp is null or r.timestamp >= ${since}) and (${traceId ?? null}::text is null or r.trace_id = ${traceId ?? null})
			union all
			select 'diagnostic:' || d.request_id, d.created_at, d.timestamp, d.deployment_id, null, null, null, d.status_code, null, null, null, null, null, null, null, null, null, d.request_id, null, null
			from request_diagnostic d where ${enabled} and d.failed and d.project_id = ${projectId}
			and (${deploymentId ?? null}::text is null or d.deployment_id = ${deploymentId ?? null})
			and (${since}::timestamp is null or d.timestamp >= ${since}) and ${!traceId}
			and not exists (select 1 from request_log_correlation link join request_log r on r.id = link.request_log_id where link.request_id = d.request_id and r.deployment_id = any(${deploymentArray}))
		), ranked as (select *, row_number() over (partition by coalesce(request_id,id) order by timestamp desc, id) as rank from candidates)
		select id, created_at as "createdAt", timestamp, deployment_id as "deploymentId", method, path, url, status_code as "statusCode", client_ip as "clientIp", wall_time as "wallTime", cpu_time as "cpuTime", outcome, response_content_type as "responseContentType", origin, request_size as "requestSize", response_size as "responseSize", trace_id as "traceId", request_id as "requestId", caller_deployment_id as "callerDeploymentId", trigger, count(*) over()::text as total
		from ranked where rank = 1 order by timestamp ${ascending ? sql`asc` : sql`desc`}, id limit ${limit}`);
	const logs = await annotateCallers(
		await annotateRequestLogs(
			ascending ? result.rows : result.rows.reverse(),
			projectId,
		),
		projectId,
	);
	return { logs, total: Number(result.rows[0]?.total ?? 0) };
}
