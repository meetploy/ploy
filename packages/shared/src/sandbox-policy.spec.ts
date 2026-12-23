import { describe, expect, test } from "vitest";

import { BUILD_MACHINE_SPECS } from "./build-enums.js";
import {
	isNativeBoatPolicyMachineType,
	NATIVE_BOAT_POLICY_MACHINE_TYPES,
	nativeBoatPolicyLimits,
} from "./sandbox-policy.js";

describe("native Boat policy bounds", () => {
	test("only small (2 vCPU, 4 GB) and default (4 vCPU, 8 GB) can be approved", () => {
		expect(
			NATIVE_BOAT_POLICY_MACHINE_TYPES.map((type) => [
				type,
				BUILD_MACHINE_SPECS[type].vcpu,
				BUILD_MACHINE_SPECS[type].memoryGb,
			]),
		).toEqual([
			["small", 2, 4],
			["default", 4, 8],
		]);
	});
	test.each(["large", "xlarge", "Default", "", null, undefined, 4])(
		"machine type %j is not approvable",
		(value) => {
			expect(isNativeBoatPolicyMachineType(value)).toBe(false);
			expect(
				nativeBoatPolicyLimits({ machineType: value, ttlSeconds: 600 }),
			).toBeNull();
		},
	);
	test("both stored bounds must be valid", () => {
		expect(
			nativeBoatPolicyLimits({ machineType: "default", ttlSeconds: 1800 }),
		).toEqual({ machineType: "default", ttlSeconds: 1800 });
		for (const value of [
			undefined,
			null,
			[],
			"small",
			{},
			{ machineType: "default" },
			{ machineType: "default", ttlSeconds: 3601 },
			{ ttlSeconds: 600 },
		]) {
			expect(nativeBoatPolicyLimits(value)).toBeNull();
		}
	});
});
