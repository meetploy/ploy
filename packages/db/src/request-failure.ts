import { sql, type SQL } from "drizzle-orm";

import {
	REQUEST_FAILURE_OUTCOMES,
	REQUEST_TIMEOUT_STATUS_CODES,
} from "@meetploy/shared";

function textList(values: readonly string[]): SQL {
	return sql.join(
		values.map((value) => sql`${value}::text`),
		sql`, `,
	);
}

/**
 * SQL twin of `requestFailureCause()`: the failure cause of a request log row,
 * or null when it succeeded. Takes the `outcome` and `status_code` column
 * expressions so it works on any alias.
 */
export function requestFailureCauseSql(outcome: SQL, statusCode: SQL): SQL {
	const outcomeCases = Object.entries(REQUEST_FAILURE_OUTCOMES).map(
		([cause, outcomes]) =>
			sql`when ${outcome} in (${textList(outcomes)}) then ${cause}::text`,
	);
	const timeoutCodes = sql.join(
		REQUEST_TIMEOUT_STATUS_CODES.map((code) => sql`${code}::int`),
		sql`, `,
	);
	return sql`(case
		${sql.join(outcomeCases, sql` `)}
		when ${statusCode} in (${timeoutCodes}) then 'timeout'
		when ${statusCode} >= 500 then 'application'
	end)`;
}
