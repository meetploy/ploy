import { HTTPException } from "hono/http-exception";

import {
	db,
	productAnalyticsConfig,
	project,
	sql,
	webAnalyticsSite,
} from "@meetploy/db";
import { projectLogsOff } from "@meetploy/db/anonymous-rows";

export const ANALYTICS_KINDS = ["web", "product"] as const;
export type AnalyticsKind = (typeof ANALYTICS_KINDS)[number];

const NAMES: Record<AnalyticsKind, string> = {
	web: "Web analytics",
	product: "Product analytics",
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Analytics store the time of each visit, so they cannot be on together with
 * request logs off. Holds the project until the end of the transaction, so
 * that both are not turned at the same time.
 */
export async function assertAnalyticsAllowed(
	tx: Transaction,
	projectId: string,
	kind: AnalyticsKind,
): Promise<void> {
	const [row] = await tx
		.select({ requestLogs: project.requestLogs })
		.from(project)
		.where(sql`${project.id} = ${projectId}`)
		.for("share");
	if (projectLogsOff(row)) {
		throw new HTTPException(409, {
			message: `${NAMES[kind]} stores the time of each visit, so it cannot be turned on while the request logs of this project are off`,
		});
	}
	const cleanup = await tx.query.projectRequestLogsCleanup.findFirst({
		where: { projectId: { eq: projectId }, completedAt: { isNull: true } },
		columns: { projectId: true },
	});
	if (cleanup) {
		throw new HTTPException(409, {
			message: `${NAMES[kind]} can be turned on once the stored request data of this project is deleted, see its request logs setting`,
		});
	}
}

/** Which analytics of a project collect data at the moment. */
export async function analyticsInUse(
	projectId: string,
	tx: Pick<typeof db, "query"> = db,
): Promise<AnalyticsKind[]> {
	const where = { projectId, enabled: true };
	const [web, product] = await Promise.all([
		tx.query.webAnalyticsSite.findFirst({
			where,
			columns: { projectId: true },
		}),
		tx.query.productAnalyticsConfig.findFirst({
			where,
			columns: { projectId: true },
		}),
	]);
	return ANALYTICS_KINDS.filter((kind) =>
		kind === "web" ? web !== undefined : product !== undefined,
	);
}

/**
 * Waits for product analytics events that are being stored. To be taken before
 * the lock of the project, in the same order as everywhere else.
 */
export async function lockProductAnalytics(
	tx: Transaction,
	projectId: string,
): Promise<void> {
	await tx.execute(
		sql`select pg_advisory_xact_lock(hashtextextended(${`product-analytics:${projectId}`},0))`,
	);
}

/** Stops both analytics; events that are being stored go first. */
export async function turnOffAnalytics(
	tx: Transaction,
	projectId: string,
): Promise<void> {
	await tx
		.update(webAnalyticsSite)
		.set({ enabled: false, updatedAt: new Date() })
		.where(
			sql`${webAnalyticsSite.projectId} = ${projectId} and ${webAnalyticsSite.enabled}`,
		);
	await tx
		.update(productAnalyticsConfig)
		.set({ enabled: false, updatedAt: new Date() })
		.where(
			sql`${productAnalyticsConfig.projectId} = ${projectId} and ${productAnalyticsConfig.enabled}`,
		);
}

export function analyticsInUseMessage(kinds: AnalyticsKind[]): string {
	return `${kinds.map((kind) => NAMES[kind]).join(" and ")} must be turned off together with the request logs, because they store the time of each visit. Confirm it with "turnOffAnalytics".`;
}
