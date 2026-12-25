import { describe, expect, test } from "vitest";

import {
	isCreationAbandonable,
	reserveSandboxCreation,
	SANDBOX_CREATION_RETRY_MS,
} from "./creation-attempt.js";

const hash = "a".repeat(64);
const binding = { snapshotId: "snapshot-A", profile: "isolated" as const };
const at = 1_000_000;
const pending = () =>
	reserveSandboxCreation(null, hash, "boat", binding, "policy-A", at);

function attemptTests() {
	test("uncertain retries preserve the exact key, body, binding and first-dispatch time", () => {
		const first = pending();
		const persisted = JSON.parse(JSON.stringify(first)) as unknown;
		const retry = reserveSandboxCreation(
			persisted,
			hash,
			"boat",
			binding,
			"policy-A",
			at + 1000,
		);
		expect(retry).toEqual(first);
	});
	test.each([
		["body", "b".repeat(64), "boat", binding, "policy-A"],
		["provider", hash, "other", binding, "policy-A"],
		[
			"snapshot",
			hash,
			"boat",
			{ ...binding, snapshotId: "snapshot-B" },
			"policy-A",
		],
		[
			"profile",
			hash,
			"boat",
			{ ...binding, profile: "task-supervisor" as const },
			"policy-A",
		],
		["policy", hash, "boat", binding, "policy-B"],
	] as const)(
		"%s drift is sticky uncertainty, never a fresh key",
		(_label, requestHash, provider, context, policy) => {
			const first = pending();
			expect(() =>
				reserveSandboxCreation(
					first,
					requestHash,
					provider,
					context,
					policy,
					at + 1,
				),
			).toThrow("changed");
			expect(first.allocatedHandle).toBeNull();
		},
	);
	test("the local uncertainty deadline never silently starts a new generation", () => {
		const first = pending();
		expect(() =>
			reserveSandboxCreation(
				first,
				hash,
				"boat",
				binding,
				"policy-A",
				at + SANDBOX_CREATION_RETRY_MS,
			),
		).toThrow("deadline");
		expect(() =>
			reserveSandboxCreation(first, hash, "boat", binding, "policy-A", at - 1),
		).toThrow("deadline");
	});
	test("a completed prior allocation gets a new key at a confirmed new-create boundary", () => {
		const first = { ...pending(), allocatedHandle: "gone-old-unit" };
		const next = reserveSandboxCreation(
			first,
			hash,
			"boat",
			binding,
			"policy-A",
			at + 1,
		);
		expect(next.key).not.toBe(first.key);
		expect(next.allocatedHandle).toBeNull();
	});
	test("can be abandoned only while unanswered and past its deadline", () => {
		const named = { ...pending(), named: true as const };
		const deadline = at + SANDBOX_CREATION_RETRY_MS;
		const day = at + 24 * 60 * 60 * 1000;
		expect(isCreationAbandonable(named, deadline - 1)).toBe(false);
		expect(isCreationAbandonable(named, deadline)).toBe(true);
		expect(isCreationAbandonable(pending(), day - 1)).toBe(false);
		expect(isCreationAbandonable(pending(), day)).toBe(true);
		expect(
			isCreationAbandonable({ ...named, allocatedHandle: "bx_known" }, day),
		).toBe(false);
		expect(isCreationAbandonable(null, day)).toBe(false);
	});
	test.each([
		"corrupt",
		{},
		{ ...pending(), binding: null },
		{ ...pending(), version: 2 },
	])("corrupt persisted metadata cannot reset creation", (invalid) => {
		expect(() =>
			reserveSandboxCreation(
				invalid,
				hash,
				"boat",
				binding,
				"policy-A",
				at + 1,
			),
		).toThrow("invalid");
	});
	test("raw request values cannot replace the opaque fingerprint", () => {
		expect(() =>
			reserveSandboxCreation(
				null,
				"raw-secret-input",
				"boat",
				binding,
				null,
				at,
			),
		).toThrow("fingerprint");
	});
}

describe("durable provider creation attempt policy", attemptTests);
