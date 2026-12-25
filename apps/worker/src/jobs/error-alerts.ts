import { randomUUID } from "node:crypto";

import {
	db,
	DeploymentStatus,
	inArray,
	LiveLogLevel,
	ProjectStatus,
	sql,
	tables,
	and,
	eq,
	lt,
} from "@meetploy/db";
import {
	errorAlertRecipients,
	isDefinitiveSendFailure,
	releaseErrorAlertSend,
	reserveErrorAlertSend,
	sendErrorAlertEmail,
} from "@meetploy/email";
import { logger } from "@meetploy/logger";
import {
	errorAlertSource,
	errorAlertStackText,
	fullHour,
	groupErrorEvents,
	matchErrorAlertIgnoreRule,
	MAX_LOG_FIELD_CHARS,
} from "@meetploy/shared";
import { projectFailureMessage } from "@meetploy/tools";

import type { ErrorEventInput } from "@meetploy/shared";

/** Newest error logs the first scan reads to learn the issues that exist. */
const BASELINE_SCAN_LIMIT = 5000;
const BASELINE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Error logs one scan reads, oldest first; the next run continues after. */
export const ERROR_ALERT_SCAN_LIMIT = 2000;
/** A project that falls further behind skips to the last hour. */
const MAX_SCAN_LAG_MS = 60 * 60 * 1000;
/** Logs land after their timestamp, so every scan rereads this much. */
export const ERROR_ALERT_SCAN_OVERLAP_MS = 15 * 60 * 1000;
/**
 * How long a new issue waits for others before its alert is sent, so a
 * deploy that breaks several things sends one digest instead of several.
 */
export const ERROR_ALERT_BATCH_WINDOW_MS = 2 * 60 * 1000;
/** A send not confirmed after this long is given up, never repeated. */
const INTERRUPTED_SEND_MS = 15 * 60 * 1000;
export const ERROR_ALERT_MAX_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 60 * 1000;
/** Issues one digest covers; any more wait for the next notification. */
const DIGEST_LIMIT = 100;
const MAX_PARSED_CHARS = 2 * MAX_LOG_FIELD_CHARS;
const MAX_SUPPRESSED_COUNTED = 10_000;
/** Failed deploys one scan reads. */
const DEPLOY_SCAN_LIMIT = 100;
/** A deploy fails at most this long after it was created. */
const DEPLOY_MAX_DURATION_MS = 6 * 60 * 60 * 1000;

type Settings = typeof tables.projectErrorAlertSettings.$inferSelect;
type Channel = typeof tables.projectAlertChannel.$inferSelect;
interface AlertProject {
	id: string;
	name: string;
	organizationId: string;
	latestDeploymentId: string | null;
	/** Deploys of other branches are previews and never alert. */
	productionBranch: string | null;
}

/**
 * Detects issues a project has not thrown before and notifies its channels.
 * Runs on the worker's schedule and only reads logs that are already stored,
 * so it adds nothing to the request or ingest path.
 */
export async function processErrorAlertsJob(now = new Date()): Promise<void> {
	const enabled = await db.query.projectErrorAlertSettings.findMany({
		where: { enabled: true },
	});
	for (const settings of enabled) {
		try {
			await runProjectErrorAlerts(settings, now);
		} catch (error) {
			logger.error("Error alerts failed for project", {
				projectId: settings.projectId,
				error,
			});
		}
	}
}

async function runProjectErrorAlerts(
	settings: Settings,
	now: Date,
): Promise<void> {
	const project = await db.query.project.findFirst({
		where: { id: settings.projectId },
		columns: {
			id: true,
			name: true,
			organizationId: true,
			latestDeploymentId: true,
			status: true,
		},
		with: { repository: { columns: { defaultBranch: true } } },
	});
	if (!project || project.status === ProjectStatus.DELETED) {
		return;
	}
	const alertProject: AlertProject = {
		...project,
		productionBranch: project.repository?.defaultBranch ?? null,
	};
	const channels = await db.query.projectAlertChannel.findMany({
		where: { projectId: project.id, enabled: true },
	});
	await detectNewIssues(settings, alertProject, channels, now);
	for (const channel of channels) {
		await deliverChannelAlerts(settings, alertProject, channel, now);
	}
}

/** Deployments of the project that may have logged since `from`. */
async function scannedDeploymentIds(
	project: AlertProject,
	from: Date,
): Promise<string[]> {
	const hourStart = new Date(from);
	hourStart.setUTCMinutes(0, 0, 0);
	const hours = await db.query.projectAnalyticsHourly.findMany({
		where: { projectId: project.id, periodStart: { gte: hourStart } },
		columns: { deploymentId: true },
	});
	const ids = new Set(hours.map((hour) => hour.deploymentId));
	if (project.latestDeploymentId) {
		ids.add(project.latestDeploymentId);
	}
	return [...ids];
}

/**
 * Production deploys that failed since `from`, as error events. A failed
 * deploy never serves, so it has no logs of its own to scan.
 */
export async function failedDeployEvents(
	project: AlertProject,
	from: Date,
	now: Date,
): Promise<ErrorEventInput[]> {
	const deployments = await db.query.deployment.findMany({
		columns: {
			id: true,
			branch: true,
			status: true,
			errorMessage: true,
			updatedAt: true,
			completedAt: true,
		},
		where: {
			projectId: project.id,
			status: { in: [DeploymentStatus.FAILURE, DeploymentStatus.TIMEOUT] },
			createdAt: {
				gte: new Date(from.getTime() - DEPLOY_MAX_DURATION_MS),
				lte: now,
			},
			updatedAt: { gte: from },
			...(project.productionBranch ? { branch: project.productionBranch } : {}),
		},
		orderBy: { updatedAt: "desc" },
		limit: DEPLOY_SCAN_LIMIT,
	});
	return deployments.map((deployment) => ({
		id: deployment.id,
		timestamp: (deployment.completedAt ?? deployment.updatedAt).toISOString(),
		deploymentId: deployment.id,
		requestUrl: `/_ploy/deploy/${encodeURIComponent(deployment.branch)}`,
		traceId: null,
		message: {
			message: projectFailureMessage({
				type: "DeploymentError",
				summary: `Deploy of ${deployment.branch} ${deployment.status === DeploymentStatus.TIMEOUT ? "timed out" : "failed"}`,
				error: deployment.errorMessage ?? "",
			}),
		},
		metadata: { source: "deploy", issueKey: "deploy" },
	}));
}

type ErrorLogQuery = NonNullable<
	Parameters<typeof db.query.liveLog.findMany>[0]
>;

async function readErrorLogs(
	where: NonNullable<ErrorLogQuery["where"]>,
	orderBy: ErrorLogQuery["orderBy"],
	limit: number,
) {
	const rows = await db.query.liveLog.findMany({
		columns: {
			id: true,
			timestamp: true,
			deploymentId: true,
			requestUrl: true,
			traceId: true,
			metadata: true,
			sequence: true,
		},
		extras: {
			text: (table) =>
				sql<string>`left(concat_ws(' ', ${table.message} ->> 'message', ${table.message} ->> 'payload'), ${MAX_PARSED_CHARS})`,
		},
		where: {
			...where,
			level: LiveLogLevel.ERROR,
			RAW: (table) =>
				sql`not (${table.metadata} ->> 'source' = 'dispatcher' and ${table.message} ->> 'message' like '[handler] %')`,
		},
		orderBy,
		limit,
	});
	return rows.map(({ text, ...row }) => ({
		...row,
		message: { message: text },
		timestamp: row.timestamp.toISOString(),
	}));
}

async function detectNewIssues(
	settings: Settings,
	project: AlertProject,
	channels: Channel[],
	now: Date,
): Promise<void> {
	const baseline = settings.baselinedAt === null;
	const from = baseline
		? new Date(now.getTime() - BASELINE_WINDOW_MS)
		: new Date(
				Math.max(
					settings.scanCursor?.getTime() ?? 0,
					now.getTime() - MAX_SCAN_LAG_MS,
				),
			);
	const limit = baseline ? BASELINE_SCAN_LIMIT : ERROR_ALERT_SCAN_LIMIT;
	const deploymentIds = await scannedDeploymentIds(project, from);

	const rows = deploymentIds.length
		? await readErrorLogs(
				{
					deploymentId: { in: deploymentIds },
					timestamp: { gte: from, lte: now },
					...(baseline ? {} : { sequence: { isNull: true } }),
				},
				baseline
					? { timestamp: "desc", sequence: "desc" }
					: { timestamp: "asc" },
				limit,
			)
		: [];

	await recordIssues(
		settings,
		project,
		channels,
		[...rows, ...(await failedDeployEvents(project, from, now))],
		{ baseline, anonymousAt: rows.some(isAnonymous) ? now : null },
	);

	const last = rows.at(-1);
	const cursor =
		!baseline && rows.length === limit && last
			? new Date(last.timestamp)
			: new Date(now.getTime() - ERROR_ALERT_SCAN_OVERLAP_MS);
	await db
		.update(tables.projectErrorAlertSettings)
		.set(
			baseline
				? { baselinedAt: now, scanCursor: cursor }
				: { scanCursor: cursor },
		)
		.where(eq(tables.projectErrorAlertSettings.id, settings.id));

	if (!baseline) {
		await detectHourlyIssues(settings, project, channels, now);
	}
}

function isAnonymous(row: { sequence: number | null }): boolean {
	return row.sequence !== null;
}

/**
 * Logs stored while request logs of the project were off only know their hour.
 * They are scanned once it is over, so that the time of an alert does not tell
 * when the request was.
 */
async function detectHourlyIssues(
	settings: Settings,
	project: AlertProject,
	channels: Channel[],
	now: Date,
): Promise<void> {
	const hourEnd = fullHour(now);
	const hour = fullHour(hourEnd.getTime() - 1);
	const scan =
		settings.hourScan?.hour === hour.toISOString() ? settings.hourScan : null;
	if (scan?.done) {
		return;
	}
	const deployments = await db.query.liveLogSequence.findMany({
		where: { deploymentId: { in: await scannedDeploymentIds(project, hour) } },
		columns: { deploymentId: true },
	});
	if (!deployments.length) {
		return;
	}

	const sequences = { ...scan?.sequences };
	const rows = await readErrorLogs(
		{
			timestamp: { eq: hour },
			OR: deployments.map(({ deploymentId }) => ({
				deploymentId,
				sequence: { gt: sequences[deploymentId] ?? 0 },
			})),
		},
		{ deploymentId: "asc", sequence: "asc" },
		ERROR_ALERT_SCAN_LIMIT,
	);
	await recordIssues(settings, project, channels, [...rows].reverse(), {
		baseline: false,
		anonymousAt: now,
	});

	for (const row of rows) {
		sequences[row.deploymentId] = row.sequence ?? 0;
	}
	await db
		.update(tables.projectErrorAlertSettings)
		.set({
			hourScan: {
				hour: hour.toISOString(),
				sequences,
				done:
					rows.length < ERROR_ALERT_SCAN_LIMIT &&
					now.getTime() - hourEnd.getTime() >= ERROR_ALERT_SCAN_OVERLAP_MS,
			},
		})
		.where(eq(tables.projectErrorAlertSettings.id, settings.id));
}

/** Stores the issues the events belong to and queues alerts for new ones. */
async function recordIssues(
	settings: Settings,
	project: AlertProject,
	channels: Channel[],
	events: ErrorEventInput[],
	{ baseline, anonymousAt }: { baseline: boolean; anonymousAt: Date | null },
): Promise<void> {
	const { issues } = groupErrorEvents(events);

	const created: string[] = [];
	const issueTable = tables.projectErrorIssue;
	for (let start = 0; start < issues.length; start += 100) {
		const values = issues.slice(start, start + 100).map((issue) => {
			const path = issue.paths[0]?.path ?? null;
			const ignored = baseline
				? null
				: matchErrorAlertIgnoreRule({ ...issue, path }, settings.ignoreRules);
			return {
				// The default id contains the time.
				...(anonymousAt
					? { id: randomUUID(), createdAt: fullHour(anonymousAt) }
					: {}),
				projectId: project.id,
				fingerprint: issue.fingerprint,
				type: issue.type?.slice(0, 200) ?? null,
				value: issue.value.slice(0, 2000),
				context: issue.context?.slice(0, 500) ?? null,
				culprit: issue.culprit?.slice(0, 500) ?? null,
				mechanism: issue.mechanism,
				source: errorAlertSource(issue.source),
				path: path?.slice(0, 500) ?? null,
				stack: errorAlertStackText(issue.frames).slice(0, 4000) || null,
				deploymentId: issue.events[0]?.deploymentId ?? null,
				traceId: issue.events[0]?.traceId ?? null,
				firstSeenAt: new Date(issue.firstSeen),
				lastSeenAt: new Date(issue.lastSeen),
				baseline,
				ignoredBy: ignored?.pattern ?? null,
			};
		});
		const upserted = await db
			.insert(issueTable)
			.values(values)
			.onConflictDoUpdate({
				target: [issueTable.projectId, issueTable.fingerprint],
				set: {
					lastSeenAt: sql`greatest(${issueTable.lastSeenAt}, excluded.last_seen_at)`,
				},
			})
			.returning({
				id: issueTable.id,
				baseline: issueTable.baseline,
				ignoredBy: issueTable.ignoredBy,
				inserted: sql<boolean>`(xmax = 0)`,
			});
		created.push(
			...upserted
				.filter((row) => row.inserted && !row.baseline && !row.ignoredBy)
				.map((row) => row.id),
		);
	}

	if (created.length && channels.length) {
		await db
			.insert(tables.projectErrorAlert)
			.values(
				created.flatMap((issueId) =>
					channels.map((channel) => ({
						projectId: project.id,
						issueId,
						channelId: channel.id,
					})),
				),
			)
			.onConflictDoNothing();
	}
}

async function deliverChannelAlerts(
	settings: Settings,
	project: AlertProject,
	channel: Channel,
	now: Date,
): Promise<void> {
	const alerts = tables.projectErrorAlert;

	// Delivery is at most once: a send that never confirmed may have arrived.
	await db
		.update(alerts)
		.set({ status: "failed", lastError: "interrupted" })
		.where(
			and(
				eq(alerts.channelId, channel.id),
				eq(alerts.status, "sending"),
				lt(alerts.claimedAt, new Date(now.getTime() - INTERRUPTED_SEND_MS)),
			),
		);

	const pending = await db.query.projectErrorAlert.findMany({
		where: {
			channelId: channel.id,
			status: "pending",
			nextAttemptAt: { lte: now },
		},
		with: { issue: true },
		orderBy: { createdAt: "asc" },
		limit: DIGEST_LIMIT,
	});
	const [oldest] = pending;
	if (
		!oldest ||
		(oldest.attempts === 0 &&
			now.getTime() - oldest.createdAt.getTime() < ERROR_ALERT_BATCH_WINDOW_MS)
	) {
		return;
	}

	const claimed = await db
		.update(alerts)
		.set({
			status: "sending",
			claimedAt: now,
			attempts: sql`${alerts.attempts} + 1`,
		})
		.where(
			and(
				inArray(
					alerts.id,
					pending.map((alert) => alert.id),
				),
				eq(alerts.status, "pending"),
			),
		)
		.returning({ id: alerts.id, attempts: alerts.attempts });
	if (!claimed.length) {
		return;
	}
	const claimedIds = claimed.map((alert) => alert.id);
	const claimedSet = new Set(claimedIds);

	const reservation = await reserveErrorAlertSend(
		channel.id,
		settings.dailyLimit,
		now,
	);
	if (!reservation) {
		await db
			.update(alerts)
			.set({ status: "rate_limited", claimedAt: null, updatedAt: now })
			.where(inArray(alerts.id, claimedIds));
		return;
	}

	const recipients = await errorAlertRecipients(
		project.organizationId,
		channel.config,
	);
	if (!recipients.length) {
		await releaseErrorAlertSend(channel.id, reservation.day);
		await db
			.update(alerts)
			.set({ status: "failed", lastError: "no_recipients" })
			.where(inArray(alerts.id, claimedIds));
		return;
	}

	const suppressed = await db.query.projectErrorAlert.findMany({
		where: {
			channelId: channel.id,
			status: "rate_limited",
			updatedAt: { gt: channel.lastNotifiedAt ?? channel.createdAt },
		},
		columns: { id: true },
		limit: MAX_SUPPRESSED_COUNTED,
	});

	try {
		await sendErrorAlertEmail(
			{
				organizationId: project.organizationId,
				projectId: project.id,
				projectName: project.name,
				issues: pending
					.filter((alert) => claimedSet.has(alert.id))
					.flatMap((alert) => (alert.issue ? [alert.issue] : [])),
				suppressedCount: suppressed.length,
				sentToday: reservation.sent,
				dailyLimit: settings.dailyLimit,
			},
			recipients,
		);
	} catch (error) {
		const definitive = isDefinitiveSendFailure(error);
		// Only a send that certainly reached nobody gives its slot back, so an
		// uncertain one can never push the day over its limit.
		if (definitive) {
			await releaseErrorAlertSend(channel.id, reservation.day);
		}
		for (const alert of claimed) {
			const retry = definitive && alert.attempts < ERROR_ALERT_MAX_ATTEMPTS;
			await db
				.update(alerts)
				.set({
					status: retry ? "pending" : "failed",
					lastError: definitive ? "send_failed" : "send_uncertain",
					claimedAt: null,
					nextAttemptAt: new Date(
						now.getTime() + RETRY_BASE_DELAY_MS * 2 ** (alert.attempts - 1),
					),
				})
				.where(eq(alerts.id, alert.id));
		}
		logger.warn("Error alert email not sent", {
			projectId: project.id,
			channelId: channel.id,
			definitive,
		});
		return;
	}

	await db
		.update(alerts)
		.set({ status: "sent", sentAt: now, lastError: null })
		.where(inArray(alerts.id, claimedIds));
	await db
		.update(tables.projectAlertChannel)
		.set({ lastNotifiedAt: now })
		.where(eq(tables.projectAlertChannel.id, channel.id));
}
