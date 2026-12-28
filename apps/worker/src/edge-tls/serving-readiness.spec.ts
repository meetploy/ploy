import { describe, expect, it } from "vitest";

import {
	isCompleteServingRound,
	servingIdentityKey,
	validateServingPolicy,
} from "./serving-readiness.js";
import { passingCells, testIdentity, testPolicy } from "./test-serving.js";

import type { ServingPolicy } from "./serving-readiness.js";

const round = (cells = passingCells()) => ({
	startedAtMs: 1000,
	completedAtMs: 1010,
	cells,
});

describe("serving proof contract", () => {
	it("rejects a partial runtime policy before using evidence", () => {
		expect(() =>
			validateServingPolicy({
				version: "synthetic",
				minimumRounds: 6,
			} as ServingPolicy),
		).toThrow();
	});
	it("rejects omitting an independently required address family", () => {
		expect(() =>
			servingIdentityKey(
				{ ...testIdentity, gatewayAddresses: ["192.0.2.1"] },
				testPolicy,
			),
		).toThrow();
	});
	it("requires a full fresh strict protocol/address matrix", () => {
		expect(isCompleteServingRound(testIdentity, testPolicy, round())).toBe(
			true,
		);
		expect(
			isCompleteServingRound(
				testIdentity,
				testPolicy,
				round(passingCells().slice(1)),
			),
		).toBe(false);
	});
	it.each([
		{ authorized: false },
		{ freshConnection: false },
		{ sessionReused: true },
		{ actualProtocol: "TLSv1.1" },
		{ leafSha256: "bb".repeat(32) },
		{ leafSha256: null },
		{ code: "SOCKET_TIMEOUT" },
		{ leafSha256: "not-a-fingerprint" },
	])("does not count an incomplete or invalid matrix cell %o", (change) => {
		const cells = passingCells();
		cells[0] = { ...cells[0], ...change };
		expect(isCompleteServingRound(testIdentity, testPolicy, round(cells))).toBe(
			false,
		);
	});
	it("rejects duplicate cells even if the count matches", () => {
		const cells = passingCells();
		cells[1] = cells[0];
		expect(isCompleteServingRound(testIdentity, testPolicy, round(cells))).toBe(
			false,
		);
	});
	it("rejects clock rollback and over-budget observations", () => {
		expect(
			isCompleteServingRound(testIdentity, testPolicy, {
				...round(),
				completedAtMs: 999,
			}),
		).toBe(false);
		expect(
			isCompleteServingRound(testIdentity, testPolicy, {
				...round(),
				completedAtMs: 1021,
			}),
		).toBe(false);
	});
	it("binds evidence to binding, generation, leaf, target and policy", () => {
		const original = servingIdentityKey(testIdentity, testPolicy);
		for (const change of [
			{ bindingId: "re-added" },
			{ storageGeneration: "2" },
			{ expectedLeafSha256: "bb".repeat(32) },
			{ gatewayAddresses: ["192.0.2.2", "2001:db8::1"] },
		]) {
			expect(
				servingIdentityKey({ ...testIdentity, ...change }, testPolicy),
			).not.toBe(original);
		}
		expect(
			servingIdentityKey(testIdentity, { ...testPolicy, version: "next" }),
		).not.toBe(original);
	});
	it("canonicalizes leaf representation and target ordering", () => {
		const alternate = {
			...testIdentity,
			expectedLeafSha256: Array.from({ length: 32 }, () => "AA").join(":"),
			gatewayAddresses: [...testIdentity.gatewayAddresses].reverse(),
		};
		expect(servingIdentityKey(alternate, testPolicy)).toBe(
			servingIdentityKey(testIdentity, testPolicy),
		);
	});
});
