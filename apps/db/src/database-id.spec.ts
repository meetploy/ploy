import { describe, expect, it } from "vitest";

import { isDeletableDatabaseId } from "./database-id.js";

describe("isDeletableDatabaseId", () => {
	it("accepts short IDs", () => {
		expect(isDeletableDatabaseId("00028b8kR6cZIszAaL3m")).toBe(true);
		expect(isDeletableDatabaseId("db_123-abc")).toBe(true);
	});

	it.each(["", ".", "..", "../..", "a/b", "a\\b", "db%2F..", " db"])(
		"refuses %j",
		(databaseId) => {
			expect(isDeletableDatabaseId(databaseId)).toBe(false);
		},
	);
});
