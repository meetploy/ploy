import { createHash, randomUUID } from "node:crypto";

import { db, tables } from "@meetploy/db";
import {
	anonymousRowSql,
	fullHourIfSql,
	projectLogsOff,
	timeSql,
} from "@meetploy/db/anonymous-rows";
import { fullHour } from "@meetploy/shared";

import type { SQL } from "@meetploy/db";

type Column = Parameters<typeof timeSql>[1];

/** Whether rows about email of this project must not tell its exact time. */
export async function emailLogsOff(
	projectId: string | null,
	database: Pick<typeof db, "query"> = db,
): Promise<boolean> {
	if (!projectId) {
		return false;
	}
	return projectLogsOff(
		await database.query.project.findFirst({
			where: { id: { eq: projectId } },
			columns: { requestLogs: true },
		}),
	);
}

/** Replaces the default id, which is made of the time, and `created_at`. */
export function anonymousIdentity(logsOff: boolean) {
	return logsOff
		? { id: randomUUID(), createdAt: fullHour(Date.now()) }
		: undefined;
}

/** The same for a table with `updated_at`. */
export function anonymousEmailRow(logsOff: boolean) {
	const identity = anonymousIdentity(logsOff);
	return identity && { ...identity, updatedAt: identity.createdAt };
}

/** Stands for a provider's message id, which contains the time it was sent. */
export function hashedMessageId(providerMessageId: string): string {
	return `sha256:${createHash("sha256").update(providerMessageId).digest("hex")}`;
}

export function storedMessageId(
	providerMessageId: string,
	logsOff: boolean,
): string {
	return logsOff ? hashedMessageId(providerMessageId) : providerMessageId;
}

function storedTime(
	row: { projectId: Column; createdAt: Column },
	time: Column | SQL,
): SQL<Date> {
	return fullHourIfSql(anonymousRowSql(row), time);
}

/** The times of a received email that is not waiting any more. */
export function endedInboundTimes(deliveredAt?: Date | null) {
	const row = tables.emailInbound;
	return {
		nextAttemptAt: null,
		createdAt: storedTime(row, row.createdAt),
		sesReceivedAt: storedTime(row, row.sesReceivedAt),
		deliveredAt: storedTime(
			row,
			deliveredAt ? timeSql(deliveredAt, row.deliveredAt) : row.deliveredAt,
		),
	};
}

/** The times of a notice that is being sent or needs no further attempt. */
export function endedNoticeTimes(times: {
	nextAttemptAt?: Date;
	sentAt?: Date;
}) {
	const row = tables.emailDeliveryNotification;
	return {
		createdAt: storedTime(row, row.createdAt),
		nextAttemptAt: storedTime(
			row,
			times.nextAttemptAt
				? timeSql(times.nextAttemptAt, row.nextAttemptAt)
				: row.nextAttemptAt,
		),
		sentAt: storedTime(
			row,
			times.sentAt ? timeSql(times.sentAt, row.sentAt) : row.sentAt,
		),
	};
}
