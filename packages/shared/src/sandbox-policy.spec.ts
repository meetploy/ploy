import { describe, expect, test } from "vitest";

import {
	isNativeBoatPolicyTtl,
	isPrivateProfilePolicyTtl,
	NATIVE_BOAT_POLICY_DEFAULT_TTL_SECONDS,
	NATIVE_BOAT_POLICY_MAX_TTL_SECONDS,
	PRIVATE_PROFILE_MAX_TTL_SECONDS,
} from "./sandbox-policy.js";

describe("approved native Boat TTL bounds", () => {
	test("the default stays 600 s and the ceiling is 3 h", () => {
		expect(NATIVE_BOAT_POLICY_DEFAULT_TTL_SECONDS).toBe(600);
		expect(NATIVE_BOAT_POLICY_MAX_TTL_SECONDS).toBe(10800);
	});
	test.each([1, 600, 3600, 3601, 10800])("accepts %d", (value) => {
		expect(isNativeBoatPolicyTtl(value)).toBe(true);
	});
	test.each([0, -1, 1.5, 10801, 86400, Number.NaN, Infinity, "600", null])(
		"refuses %j",
		(value) => {
			expect(isNativeBoatPolicyTtl(value)).toBe(false);
		},
	);
});

describe("private profile policy TTL bounds", () => {
	test("the ceiling stays one hour", () => {
		expect(PRIVATE_PROFILE_MAX_TTL_SECONDS).toBe(3600);
	});
	test.each([1, 600, 3600])("accepts %d", (value) => {
		expect(isPrivateProfilePolicyTtl(value)).toBe(true);
	});
	test.each([0, 1.5, 3601, 10800, "600", null])("refuses %j", (value) => {
		expect(isPrivateProfilePolicyTtl(value)).toBe(false);
	});
});
