import { describe, expect, it } from "vitest";

import { applyRuntimeDatabaseScope } from "./runtime-scope.js";

describe("applyRuntimeDatabaseScope", () => {
	it("ignores database and organization scope supplied in the body", () => {
		const request = applyRuntimeDatabaseScope(
			{
				databaseId: "foreign-database",
				organizationId: "foreign-organization",
				method: "prepare",
				query: "select 1",
			},
			{
				databaseId: "bound-database",
				organizationId: "bound-organization",
			},
		);

		expect(request).toMatchObject({
			databaseId: "bound-database",
			organizationId: "bound-organization",
			method: "prepare",
			query: "select 1",
		});
	});
});
