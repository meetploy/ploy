/* eslint no-useless-escape: "off" -- Malformed raw JSON fixture keeps literal escaping explicit. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Script } from "node:vm";

import { describe, expect, it } from "vitest";

import {
	executionInitialSupervisorInputSchema,
	executionInitialSupervisorSource,
	executionInitialSupervisorSha256,
	parseExecutionInitialSupervisorInput,
} from "./execution-initial-supervisor.js";
import { canonical } from "./testing/execution-initial-supervisor.fixture.js";

export function input(operation = "reserve") {
	const now = Date.now();
	return {
		version: 1,
		operation,
		startId: "a".repeat(64),
		requestHash: "b".repeat(64),
		initialDescriptorHash: "c".repeat(64),
		actor: {
			taskId: "test-task",
			attemptId: "test-attempt",
			epoch: 1,
			bootId: "test-boot",
			conversationId: "test-chat",
			executionExpiresAt: now + 60000,
		},
		initialAgentHash: "d".repeat(64),
		sourceApiUrl: "https://source.invalid/api",
		runtimeSha256: "e".repeat(64),
		configSha256: "f".repeat(64),
		configByteLength: 1024,
		startIssuedAt: now,
		startExpiresAt: now + 30000,
		issuedAt: now,
		expiresAt: now + 3000,
		challenge: Buffer.alloc(32, 1).toString("base64url"),
		stagingId: "12345678-1234-4234-8234-123456789abc",
	};
}
describe("initial supervisor pure contract", () => {
	it("exports fixed executable bytes and matching SHA", () => {
		expect(executionInitialSupervisorSource).toContain("node:fs");
		expect(executionInitialSupervisorSha256).toBe(
			createHash("sha256")
				.update(executionInitialSupervisorSource)
				.digest("hex"),
		);
	});
	it("accepts only strict bounded original and fresh windows", () => {
		expect(executionInitialSupervisorInputSchema.parse(input()).version).toBe(
			1,
		);
		for (const patch of [
			{ command: "evil" },
			{ expiresAt: Date.now() + 100000 },
			{ epoch: 2 },
			{ challenge: "x" },
			{ stagingId: "../escape" },
			{ sourceApiUrl: "https://source.invalid/api?x=1" },
		]) {
			expect(() =>
				parseExecutionInitialSupervisorInput({ ...input(), ...patch }),
			).toThrow("EXECUTION_INITIAL_SUPERVISOR_INVALID");
		}
	});
});

describe("initial supervisor untrusted metadata", () => {
	it("has standalone valid syntax and only fixed sanitized failures", () => {
		expect(() => new Script(executionInitialSupervisorSource)).not.toThrow();
		for (const raw of [
			"e30",
			Buffer.from('{\"version\":1,\"version\":1}').toString("base64url"),
			Buffer.from(canonical({ ...input(), private: "DO-NOT-LEAK" })).toString(
				"base64url",
			),
			"x".repeat(22000),
		]) {
			const result = spawnSync(
				process.execPath,
				["-e", executionInitialSupervisorSource, raw],
				{ encoding: "utf8", timeout: 3000 },
			);
			expect(result.status).toBe(1);
			expect(result.stdout).toBe("");
			expect(result.stderr).toBe("EXECUTION_INITIAL_SUPERVISOR_UNKNOWN");
		}
	});
	it("never invokes packet getters, accepts class instances, or coerces numbers", () => {
		let accessed = false;
		const getter = { ...input() };
		Object.defineProperty(getter, "actor", {
			enumerable: true,
			get() {
				accessed = true;
				throw Error("private");
			},
		});
		expect(() => parseExecutionInitialSupervisorInput(getter)).toThrow(
			"EXECUTION_INITIAL_SUPERVISOR_INVALID",
		);
		expect(accessed).toBe(false);
		for (const raw of [
			Object.assign(new Date(), input()),
			{ ...input(), issuedAt: "10" },
			{ ...input(), actor: { ...input().actor, epoch: 2 } },
			{ ...input(), startExpiresAt: input().startIssuedAt + 30001 },
		]) {
			expect(() => parseExecutionInitialSupervisorInput(raw)).toThrow(
				"EXECUTION_INITIAL_SUPERVISOR_INVALID",
			);
		}
	});
});
