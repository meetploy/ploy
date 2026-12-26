import { Decimal } from "decimal.js";

import {
	calculateCountedRequestsCost,
	calculateDBCost,
	calculateLiveLogCost,
	calculateRequestLogCost,
	calculateWorkflowInvocationCost,
	NS_PER_MS,
} from "@/config/pricing.js";

import { db, inArray, sql, tables, type SQL } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	fullHour,
	isFullHour,
	resolveMonthlyCpuAllowanceMs,
} from "@meetploy/shared";

import type {
	DBUsageStats,
	InternalUsageStats,
	LogBillingStats,
} from "@/jobs/types.js";

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Hold one lock from selection through the billed marker and credit update.
// The outer Redis job lock can expire; this lock follows transaction lifetime.
async function lockBillingBatch(tx: DbTransaction): Promise<void> {
	await tx.execute(sql`select pg_advisory_xact_lock(1819242087)`);
}

function creditsAfter(amount: Decimal): SQL {
	return sql`((credits)::numeric - (${amount.toString()})::numeric)::text`;
}

/**
 * Deduct credits in a single statement so concurrent billing runs cannot lose
 * an update.
 *
 * `credits` is a text column, so it is cast to numeric for the arithmetic and
 * back for storage. Reading the balance into JS and writing it back — which is
 * what this replaces — let two workers each read the same balance and each
 * write their own result, silently discarding one of the deductions.
 */
async function deductCredits(
	tx: DbTransaction,
	organizationId: string,
	amount: Decimal,
): Promise<void> {
	if (!amount.greaterThan(0)) {
		return;
	}

	await tx.execute(sql`
		update organization
		set credits = ${creditsAfter(amount)},
			updated_at = now()
		where id = ${organizationId}
	`);

	logger.info("Deducted organization credits", {
		organizationId,
		deducted: amount.toString(),
	});
}

/** Deducts credits without a log line or an `updated_at` that tell when. */
async function deductCreditsSilently(
	tx: DbTransaction,
	organizationId: string,
	amount: Decimal,
): Promise<void> {
	await tx.execute(sql`
		update organization
		set credits = ${creditsAfter(amount)}
		where id = ${organizationId}
	`);
}

// Start of the current calendar month, in the UTC wall time timestamps are
// stored in.
const CURRENT_PERIOD_SQL = sql.raw(
	"date_trunc('month', now() at time zone 'utc')",
);

const CURRENT_HOUR_SQL = sql.raw(
	"date_trunc('hour', now() at time zone 'utc')",
);

const COUNT_COLUMNS = [
	"requests",
	"cpu_time_ns",
	"request_bytes",
	"response_bytes",
	"informational_responses",
	"success_responses",
	"redirect_responses",
	"client_error_responses",
	"server_error_responses",
	"other_responses",
	"platform_dependency_failures",
	"platform_runtime_failures",
	"application_input_failures",
	"application_exception_failures",
	"application_response_failures",
	"unknown_failures",
];

/** SQL for the organization's monthly CPU allowance; null means none. */
function cpuAllowanceSql(): SQL {
	const allowance = resolveMonthlyCpuAllowanceMs(process.env);
	const value = (ms: number | undefined) =>
		ms === undefined ? sql`null::bigint` : sql`${ms}::bigint`;
	return sql`(case plan when 'enterprise' then ${value(allowance.enterprise)} when 'pro' then ${value(allowance.pro)} else ${value(allowance.free)} end)`;
}

/**
 * Add billed CPU time to the organization's usage for the current month, and
 * mark it over its allowance once the total passes it.
 */
async function recordCpuUsage(
	tx: DbTransaction,
	organizationId: string,
	cpuMs: number,
	limitedAt = sql`now()`,
): Promise<void> {
	if (cpuMs <= 0) {
		return;
	}
	const amount = Math.round(cpuMs);
	const usage = sql`(case when usage_period_start = ${CURRENT_PERIOD_SQL} then usage_cpu_ms + ${amount}::bigint else ${amount}::bigint end)`;
	const usageAgain = sql`(case when usage_period_start = ${CURRENT_PERIOD_SQL} then usage_cpu_ms + ${amount}::bigint else ${amount}::bigint end)`;
	await tx.execute(sql`
		update organization
		set usage_cpu_ms = ${usage},
			usage_period_start = ${CURRENT_PERIOD_SQL},
			usage_limited_at = case
				when ${cpuAllowanceSql()} is not null and ${usageAgain} > ${cpuAllowanceSql()}
					then coalesce(usage_limited_at, ${limitedAt})
				else null
			end
		where id = ${organizationId}
	`);
}

/**
 * Start a new usage period for organizations whose month has ended, and lift
 * the limit of those back within their allowance, e.g. after an upgrade.
 * Returns how many organizations had their limit lifted.
 */
export async function refreshUsageLimits(): Promise<number> {
	await db.execute(sql`
		update organization
		set usage_cpu_ms = 0,
			usage_period_start = ${CURRENT_PERIOD_SQL},
			usage_limited_at = null
		where usage_period_start < ${CURRENT_PERIOD_SQL}
	`);
	const lifted = await db.execute(sql`
		update organization
		set usage_limited_at = null
		where usage_limited_at is not null
			and (${cpuAllowanceSql()} is null or usage_cpu_ms <= ${cpuAllowanceSql()})
		returning id
	`);
	return lifted.rows.length;
}

/**
 * Bill one batch of request and live logs.
 *
 * Unlike the previous per-project version, this reads a single global batch and
 * groups it by organization in memory. The old shape fetched an unfiltered
 * batch once per project and then discarded the rows belonging to other
 * projects, so with N projects pending it re-read the same rows N times.
 */
export async function processLogBillingBatch(
	batchSize: number,
): Promise<LogBillingStats> {
	return await db.transaction(async (tx) => {
		await lockBillingBatch(tx);
		const now = new Date();
		const costByOrganization = new Map<string, Decimal>();
		const cpuByOrganization = new Map<string, number>();

		const addCost = (organizationId: string, cost: Decimal): void => {
			const current = costByOrganization.get(organizationId) ?? new Decimal(0);
			costByOrganization.set(organizationId, current.plus(cost));
		};

		const requestLogs = await tx.query.requestLog.findMany({
			where: {
				billedAt: { isNull: true },
			},
			columns: { id: true, cpuTime: true, deploymentId: true, trigger: true },
			orderBy: { createdAt: "asc" },
			limit: batchSize,
		});

		const liveLogs = await tx.query.liveLog.findMany({
			where: {
				billedAt: { isNull: true },
			},
			columns: { id: true, price: true, deploymentId: true, sequence: true },
			orderBy: { createdAt: "asc" },
			limit: batchSize,
		});
		// Stored while request logs of the project were off. They leave no time
		// behind that is more exact than the hour: see processCounterBillingBatch.
		const anonymousCost = new Map<string, Decimal>();
		const [anonymousLogs, fullLogs] = [
			liveLogs.filter((log) => log.sequence !== null),
			liveLogs.filter((log) => log.sequence === null),
		];

		const deploymentIds = [
			...new Set([
				...requestLogs.map((log) => log.deploymentId),
				...liveLogs.map((log) => log.deploymentId),
			]),
		];
		const deployments =
			deploymentIds.length > 0
				? await tx.query.deployment.findMany({
						where: { id: { in: deploymentIds } },
						columns: { id: true },
						with: {
							project: {
								columns: { organizationId: true },
							},
						},
					})
				: [];
		const organizationByDeployment = new Map(
			deployments.flatMap((deployment) =>
				deployment.project
					? [[deployment.id, deployment.project.organizationId] as const]
					: [],
			),
		);

		for (const log of requestLogs) {
			const organizationId = organizationByDeployment.get(log.deploymentId);

			// Orphaned rows — the deployment or project is gone — are still marked
			// billed. Leaving them would make them permanently unbillable *and* have
			// them rescanned by every subsequent run.
			if (organizationId) {
				addCost(
					organizationId,
					log.trigger === "workflow"
						? calculateWorkflowInvocationCost(log.cpuTime ?? 0)
						: calculateRequestLogCost(log.cpuTime ?? 0),
				);
				cpuByOrganization.set(
					organizationId,
					(cpuByOrganization.get(organizationId) ?? 0) + (log.cpuTime ?? 0),
				);
			}
		}

		for (const log of liveLogs) {
			const organizationId = organizationByDeployment.get(log.deploymentId);

			if (organizationId) {
				const cost = log.price
					? calculateLiveLogCost().plus(new Decimal(log.price))
					: calculateLiveLogCost();
				if (log.sequence === null) {
					addCost(organizationId, cost);
				} else {
					anonymousCost.set(
						organizationId,
						cost.plus(anonymousCost.get(organizationId) ?? 0),
					);
				}
			}
		}

		if (requestLogs.length > 0) {
			await tx
				.update(tables.requestLog)
				.set({ billedAt: now })
				.where(
					inArray(
						tables.requestLog.id,
						requestLogs.map((log) => log.id),
					),
				);
		}

		for (const [logs, billedAt] of [
			[fullLogs, now],
			[anonymousLogs, fullHour(now)],
		] as const) {
			if (logs.length > 0) {
				await tx
					.update(tables.liveLog)
					.set({ billedAt })
					.where(
						inArray(
							tables.liveLog.id,
							logs.map((log) => log.id),
						),
					);
			}
		}

		let totalCost = new Decimal(0);
		for (const [organizationId, cost] of costByOrganization) {
			await deductCredits(tx, organizationId, cost);
			totalCost = totalCost.plus(cost);
		}
		for (const [organizationId, cost] of anonymousCost) {
			await deductCreditsSilently(tx, organizationId, cost);
		}
		for (const [organizationId, cpuMs] of cpuByOrganization) {
			await recordCpuUsage(tx, organizationId, cpuMs);
		}

		return {
			requestLogsProcessed: requestLogs.length,
			liveLogsProcessed: fullLogs.length,
			organizationsUpdated: costByOrganization.size,
			creditsDeducted: totalCost.toString(),
			// A full batch on either side means there is very likely more waiting.
			hasMore: requestLogs.length >= batchSize || liveLogs.length >= batchSize,
		};
	});
}

/**
 * Bill counted requests (docs/request-counters.md) and move them to the hourly
 * counters, in one transaction.
 *
 * On a quiet project this runs seconds after a request, so it leaves no time
 * behind that is more exact than the hour: no log line, no updated_at.
 */
export async function processCounterBillingBatch(
	batchSize: number,
): Promise<{ hasMore: boolean }> {
	return await db.transaction(async (tx) => {
		await lockBillingBatch(tx);

		const batches = await tx.query.requestCounterBatch.findMany({
			columns: {
				id: true,
				deploymentId: true,
				organizationId: true,
				kind: true,
				requests: true,
				cpuTimeNs: true,
			},
			limit: batchSize,
		});
		if (batches.length === 0) {
			return { hasMore: false };
		}

		// The lock keeps a deployment until its counts are in the hourly
		// counters, which refer to it. One that is being deleted counts as gone:
		// waiting for it would hold up all billing.
		const deployments = await tx.execute<{
			id: string;
			organization_id: string;
		}>(sql`
			select deployment.id, project.organization_id
			from deployment
			join project on project.id = deployment.project_id
			where ${inArray(sql`deployment.id`, [
				...new Set(batches.map((batch) => batch.deploymentId)),
			])}
			for key share of deployment skip locked
		`);
		const organizationByDeployment = new Map(
			deployments.rows.map((row) => [row.id, row.organization_id]),
		);

		const totals = new Map<string, { cost: Decimal; cpuTimeNs: bigint }>();
		for (const batch of batches) {
			const organizationId =
				organizationByDeployment.get(batch.deploymentId) ??
				batch.organizationId;
			const total = totals.get(organizationId) ?? {
				cost: new Decimal(0),
				cpuTimeNs: 0n,
			};
			totals.set(organizationId, {
				cost: total.cost.plus(
					calculateCountedRequestsCost(
						batch.kind,
						batch.requests,
						batch.cpuTimeNs,
					),
				),
				cpuTimeNs: total.cpuTimeNs + batch.cpuTimeNs,
			});
		}

		const billed = inArray(
			tables.requestCounterBatch.id,
			batches.map((batch) => batch.id),
		);
		await tx.execute(sql`
			insert into request_counter_hourly (
				deployment_id, period_start, kind, ${sql.raw(COUNT_COLUMNS.join(", "))}
			)
			select deployment_id, period_start, kind,
				${sql.raw(COUNT_COLUMNS.map((column) => `sum(${column})::bigint`).join(", "))}
			from request_counter_batch
			where ${billed} and ${inArray(sql`deployment_id`, [
				...organizationByDeployment.keys(),
			])}
			group by deployment_id, period_start, kind
			on conflict (deployment_id, period_start, kind) do update set
				${sql.raw(COUNT_COLUMNS.map((column) => `${column} = request_counter_hourly.${column} + excluded.${column}`).join(", "))}
		`);
		await tx.delete(tables.requestCounterBatch).where(billed);

		for (const [organizationId, { cost, cpuTimeNs }] of totals) {
			await deductCreditsSilently(tx, organizationId, cost);
			await recordCpuUsage(
				tx,
				organizationId,
				Number(cpuTimeNs) / NS_PER_MS,
				CURRENT_HOUR_SQL,
			);
		}

		return { hasMore: batches.length >= batchSize };
	});
}

/**
 * Charges the usage of an organization and marks its rows as billed. A row
 * under a full hour was stored while request logs were off, see
 * processLogBillingBatch: it is billed without a trace of when.
 */
async function billUsage(
	tx: DbTransaction,
	organizationId: string,
	table: typeof tables.internalUsageLog | typeof tables.dbUsageLog,
	usage: { id: string; createdAt: Date; cost: Decimal }[],
) {
	const now = new Date();
	const sumOf = (rows: typeof usage) =>
		rows.reduce((sum, row) => sum.plus(row.cost), new Decimal(0));
	const anonymous = usage.filter((row) => isFullHour(row.createdAt));
	const named = usage.filter((row) => !isFullHour(row.createdAt));
	for (const [rows, billedAt] of [
		[named, now],
		[anonymous, fullHour(now)],
	] as const) {
		if (rows.length > 0) {
			await tx
				.update(table)
				.set({ billedAt })
				.where(
					inArray(
						table.id,
						rows.map((row) => row.id),
					),
				);
		}
	}

	const totalCost = sumOf(named);
	await deductCredits(tx, organizationId, totalCost);
	if (anonymous.length > 0) {
		await deductCreditsSilently(tx, organizationId, sumOf(anonymous));
	}
	return {
		processed: named.length,
		hasProgress: usage.length > 0,
		creditsDeducted: totalCost.toString(),
		organizationUpdated: totalCost.greaterThan(0),
	};
}

export async function processInternalUsageBilling(
	organizationId: string,
	batchSize: number,
): Promise<InternalUsageStats> {
	return await db.transaction(async (tx) => {
		await lockBillingBatch(tx);
		const internalUsageLogs = await tx.query.internalUsageLog.findMany({
			where: {
				organizationId: { eq: organizationId },
				billedAt: { isNull: true },
			},
			columns: { id: true, createdAt: true, price: true },
			orderBy: { createdAt: "asc" },
			limit: batchSize,
		});
		const { processed, ...stats } = await billUsage(
			tx,
			organizationId,
			tables.internalUsageLog,
			internalUsageLogs.map((log) => ({
				...log,
				cost: new Decimal(log.price || 0),
			})),
		);
		return { internalUsageLogsProcessed: processed, ...stats };
	});
}

export async function processDBUsageBilling(
	organizationId: string,
	batchSize: number,
): Promise<DBUsageStats> {
	return await db.transaction(async (tx) => {
		await lockBillingBatch(tx);
		const dbUsageLogs = await tx.query.dbUsageLog.findMany({
			where: {
				organizationId: { eq: organizationId },
				billedAt: { isNull: true },
			},
			columns: {
				id: true,
				createdAt: true,
				price: true,
				rowsRead: true,
				rowsWritten: true,
			},
			orderBy: { createdAt: "asc" },
			limit: batchSize,
		});
		const { processed, ...stats } = await billUsage(
			tx,
			organizationId,
			tables.dbUsageLog,
			dbUsageLogs.map((log) => ({
				...log,
				// Use the pre-calculated price when the producer set one.
				cost: log.price
					? new Decimal(log.price)
					: calculateDBCost(log.rowsRead, log.rowsWritten),
			})),
		);
		return { dbUsageLogsProcessed: processed, ...stats };
	});
}
