/**
 * The columns of a row that tell more than the full hour, `id` if it is made
 * of the time (`shortid`) instead of being random.
 */
export function exactColumns(row: Record<string, unknown>): string[] {
	return Object.entries(row)
		.filter(([name, value]) =>
			value instanceof Date
				? value.getTime() % 3_600_000 !== 0
				: name === "id" && !/^[\da-f]{8}(-[\da-f]{4}){3}/.test(String(value)),
		)
		.map(([name]) => name)
		.sort();
}
