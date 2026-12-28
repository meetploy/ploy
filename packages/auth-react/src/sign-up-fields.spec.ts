import { describe, expect, it } from "vitest";

import {
	signUpFields,
	signUpFieldsError,
	signUpMetadata,
} from "./sign-up-fields.js";

describe("signUpFields", () => {
	it("adds a name field when the project requires a name", () => {
		expect(signUpFields([], true)).toEqual(["name"]);
		expect(signUpFields(["company"], true)).toEqual(["name", "company"]);
	});

	it("keeps an explicit name field in place", () => {
		expect(signUpFields(["company", "name"], true)).toEqual([
			"company",
			"name",
		]);
	});

	it("shows only the configured fields when no name is required", () => {
		expect(signUpFields([], false)).toEqual([]);
		expect(signUpFields(["company"], false)).toEqual(["company"]);
	});
});

describe("signUpMetadata", () => {
	it("sends nothing without fields", () => {
		expect(signUpMetadata([], { name: "Ada" })).toBeUndefined();
	});

	it("sends trimmed values of the shown fields only", () => {
		expect(
			signUpMetadata(["name", "company"], {
				name: "  Ada Lovelace ",
				stale: "x",
			}),
		).toEqual({ name: "Ada Lovelace", company: "" });
	});
});

describe("signUpFieldsError", () => {
	it("requires a non-blank name when the project requires one", () => {
		expect(signUpFieldsError({}, true)).toBe("Enter your name");
		expect(signUpFieldsError({ name: "   " }, true)).toBe("Enter your name");
		expect(signUpFieldsError({ name: "Ada" }, true)).toBeNull();
	});

	it("accepts a missing name otherwise", () => {
		expect(signUpFieldsError({}, false)).toBeNull();
	});
});
