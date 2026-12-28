import { db, LiveLogLevel, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";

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
	/**
	 * The one run this reports, for a failure that sends an alert every time
	 * and not only the first time. The Issues tab still groups them.
	 */
	occurrence?: string;
	/** Leads the message, e.g. `Cron NIGHTLY_REPORT failed`. */
	summary: string;
	error: string;
	/** Shown as the log's path, e.g. `/_ploy/cron/NIGHTLY_REPORT`. */
	requestUrl: string;
	traceId?: string | null;
	metadata?: Record<string, unknown>;
}

/** `CronExecutionError: Cron NIGHTLY_REPORT failed: <error>`, as it is logged. */
export function projectFailureMessage(
	failure: Pick<ProjectFailure, "type" | "summary" | "error">,
): string {
	const error = failure.error.trim().slice(0, MAX_ERROR_CHARS);
	return `${failure.type}: ${failure.summary}${error ? `: ${error}` : ""}`;
}

/**
 * What `recordProjectFailure` does, but it rejects when the failure cannot be
 * logged. Pass a transaction to settle the work and log its failure together.
 */
export async function insertProjectFailure(
	failure: ProjectFailure,
	database: Pick<typeof db, "query" | "insert"> = db,
	now = new Date(),
): Promise<void> {
	const deploymentId =
		failure.deploymentId ??
		(
			await database.query.project.findFirst({
				where: { id: failure.projectId },
				columns: { latestDeploymentId: true },
			})
		)?.latestDeploymentId;
	if (!deploymentId) {
		return;
	}
	const issueKey = `${failure.source}:${failure.subject}`;
	await database.insert(tables.liveLog).values({
		deploymentId,
		requestUrl: failure.requestUrl,
		level: LiveLogLevel.ERROR,
		message: { message: projectFailureMessage(failure) },
		metadata: {
			...failure.metadata,
			source: failure.source,
			issueKey,
			...(failure.occurrence
				? { alertKey: `${issueKey}:${failure.occurrence}` }
				: {}),
			projectId: failure.projectId,
		},
		traceId: failure.traceId ?? null,
		timestamp: now,
		processedAt: now,
		billedAt: now,
	});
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
		await insertProjectFailure(failure);
	} catch (error) {
		logger.warn("Could not log a project failure", {
			projectId: failure.projectId,
			source: failure.source,
			err: error instanceof Error ? error : new Error(String(error)),
		});
	}
}
