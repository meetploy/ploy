import { describe, expect, test } from "vitest";

import { BUILD_MACHINE_SPECS, BuildMachineType } from "./build-enums.js";
import {
	isNativeBoatPolicyTtl,
	isPrivateProfilePolicyTtl,
	isSandboxMachineType,
	NATIVE_BOAT_POLICY_DEFAULT_TTL_SECONDS,
	NATIVE_BOAT_POLICY_MAX_TTL_SECONDS,
	PRIVATE_PROFILE_MAX_TTL_SECONDS,
	SANDBOX_MACHINE_TYPES,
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

describe("machine sizes a sandbox launch may ask for", () => {
	test("are the build machine types without xlarge, in the same order", () => {
		expect([...SANDBOX_MACHINE_TYPES, BuildMachineType.XLARGE]).toEqual(
			Object.keys(BUILD_MACHINE_SPECS),
		);
	});
	test("have the CPUs and memory the docs name", () => {
		expect(
			SANDBOX_MACHINE_TYPES.map((type) => {
				const { vcpu, memoryGb } =
					BUILD_MACHINE_SPECS[type as BuildMachineType];
				return [type, vcpu, memoryGb];
			}),
		).toEqual([
			["small", 2, 4],
			["default", 4, 8],
			["large", 8, 16],
		]);
	});
	test.each(["xlarge", "", "Large", 4, null, undefined, ["large"]])(
		"refuses %j",
		(value) => {
			expect(isSandboxMachineType(value)).toBe(false);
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
