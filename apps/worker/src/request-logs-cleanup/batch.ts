import { sql, withStatementTimeout } from "@meetploy/db";

import type { Column, RequestLogsCleanupPosition, SQL } from "@meetploy/db";

/** Rows per statement. */
export const CLEANUP_BATCH_SIZE = 2000;
export const STATEMENT_TIMEOUT_MS = 30_000;

export interface CleanupScope {
	projectId: string;
	organizationId: string;
	/** From when on every request followed the setting. */
	settledAt: Date;
	/** Set if request logs are on again: later rows stay. */
	before: Date | null;
}

export interface StepResult {
	/** Rows deleted or cleaned. */
	rows: number;
	/** `waiting` is tried again in a minute, `more` right away. */
	state: "done" | "more" | "waiting";
	/** Where `more` goes on, for a step that needs it. */
	position?: RequestLogsCleanupPosition | null;
}

export interface CleanupStep {
	name: string;
	run: (
		scope: CleanupScope,
		position: RequestLogsCleanupPosition | null,
	) => Promise<StepResult>;
}

export type Tx = Parameters<Parameters<typeof withStatementTimeout>[1]>[0];

export async function batch(
	run: (tx: Tx) => Promise<number>,
	size = CLEANUP_BATCH_SIZE,
): Promise<StepResult> {
	const rows = await withStatementTimeout(STATEMENT_TIMEOUT_MS, run);
	return { rows, state: rows < size ? "done" : "more" };
}

/** Whether a row is from before request logs were turned on again. */
export function isOld(scope: CleanupScope, column: Column): SQL {
	return scope.before
		? sql`${column} < ${sql.param(scope.before, column)}::timestamp`
		: sql`true`;
}

export const hour = (column: Column) => sql`date_trunc('hour', ${column})`;
export const randomId = sql`gen_random_uuid()::text`;
