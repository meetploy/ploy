import { db, LiveLogLevel, RequestLogs, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

import { insertAnonymousLiveLogs } from "./anonymous-live-log.js";

import type { ErrorAlertSource } from "@meetploy/shared";

const MAX_ERROR_CHARS = 4000;

/**
 * A failure of work Ploy runs for a project outside a request: a cron run, a
 * workflow, a dead-lettered queue message, an inbound email, an auth hook.
 * The worker wrapper answers these with an error instead of logging, so
 * nothing would reach the project's logs, issues, or error alerts otherwise.
 */
export interface ProjectFailure {
	projectId: string;
	/** Where the failure is logged; the project's live deployment when omitted. */
	deploymentId?: string | null;
	source: Exclude<ErrorAlertSource, "worker" | "deploy">;
	/** Stable error type the issue is named after, e.g. `CronExecutionError`. */
	type: string;
	/**
	 * What failed, e.g. the cron binding's name. Part of the issue's
	 * fingerprint, so the same error in two cron jobs is two issues.
	 */
	subject: string;
	/** Leads the message, e.g. `Cron NIGHTLY_REPORT failed`. */
	summary: string;
	error: string;
	/** Shown as the log's path, e.g. `/_ploy/cron/NIGHTLY_REPORT`. */
	requestUrl: string;
	traceId?: string | null;
	metadata?: Record<string, unknown>;
	/** Which run failed. Not stored while request logs of the project are off. */
	runMetadata?: Record<string, unknown>;
}

/** `CronExecutionError: Cron NIGHTLY_REPORT failed: <error>`, as it is logged. */
export function projectFailureMessage(
	failure: Pick<ProjectFailure, "type" | "summary" | "error">,
): string {
	const error = failure.error.trim().slice(0, MAX_ERROR_CHARS);
	return `${failure.type}: ${failure.summary}${error ? `: ${error}` : ""}`;
}

/**
 * Logs the failure as an error on the project's deployment, where the Logs and
 * Issues tabs show it and error alerts pick it up. Only failure paths call
 * this. Platform rows are never billed. Never rejects: a failure that cannot
 * be logged must not change how the failed work is settled.
 */
export async function recordProjectFailure(
	failure: ProjectFailure,
): Promise<void> {
	try {
		const project = await db.query.project.findFirst({
			where: { id: failure.projectId },
			columns: { latestDeploymentId: true, requestLogs: true },
		});
		const deploymentId = failure.deploymentId ?? project?.latestDeploymentId;
		if (!project || !deploymentId) {
			return;
		}
		const now = new Date();
		const log = {
			deploymentId,
			level: LiveLogLevel.ERROR,
			message: { message: projectFailureMessage(failure) },
			metadata: {
				...failure.metadata,
				source: failure.source,
				issueKey: `${failure.source}:${failure.subject}`,
				projectId: failure.projectId,
			},
		};
		if (project.requestLogs === RequestLogs.OFF) {
			await db.transaction((tx) =>
				insertAnonymousLiveLogs(tx, [{ ...log, timestamp: now, free: true }]),
			);
			return;
		}
		await db.insert(tables.liveLog).values({
			...log,
			metadata: { ...failure.runMetadata, ...log.metadata },
			requestUrl: failure.requestUrl,
			traceId: failure.traceId ?? null,
			timestamp: now,
			processedAt: now,
			billedAt: now,
		});
	} catch (error) {
		logger.warn("Could not log a project failure", {
			projectId: failure.projectId,
			source: failure.source,
			err: error instanceof Error ? error : new Error(String(error)),
		});
	}
}
