/**
 * Per-row database usage prices in nanodollars (1e-9 USD), set to the
 * upstream SQLite storage provider's list overage rates: $1 per billion rows
 * read and $1 per million rows written. Rows read counts every row a
 * statement scans, not only the rows it returns, and rows written includes
 * index writes, which is how the provider meters them.
 */
export const DB_ROW_READ_PRICE_NANODOLLARS = 1n;
export const DB_ROW_WRITTEN_PRICE_NANODOLLARS = 1_000n;

const NANODOLLARS_PER_DOLLAR = 1_000_000_000n;

function rowCount(value: number): bigint {
	return Number.isFinite(value) && value > 0 ? BigInt(Math.trunc(value)) : 0n;
}

/** Exact USD price of a DB usage entry as a plain decimal string. */
export function dbUsagePrice(rowsRead: number, rowsWritten: number): string {
	const nanodollars =
		rowCount(rowsRead) * DB_ROW_READ_PRICE_NANODOLLARS +
		rowCount(rowsWritten) * DB_ROW_WRITTEN_PRICE_NANODOLLARS;
	const dollars = nanodollars / NANODOLLARS_PER_DOLLAR;
	const fraction = (nanodollars % NANODOLLARS_PER_DOLLAR)
		.toString()
		.padStart(9, "0")
		.replace(/0+$/, "");
	return fraction ? `${dollars}.${fraction}` : dollars.toString();
}
