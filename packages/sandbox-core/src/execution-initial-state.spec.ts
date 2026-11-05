import { expect, test } from "vitest";

import {
	executionCanonicalHash,
	executionSignedBytes,
} from "./execution-authority.js";
import {
	executionInitialStateRequestHash,
	signExecutionInitialStateRequest,
	signExecutionInitialStateResponse,
	verifyExecutionInitialStateRequest,
	verifyExecutionInitialStateResponse,
} from "./execution-initial-state.js";
import { initialStateFixture } from "./testing/execution-initial-state.fixture.js";

function unsigned<T extends { signature: string }>(value: T) {
	const { signature: _signature, ...body } = value;
	return body;
}
function stateTests() {
	test.each([
		["provision", "registered"],
		["start", "starting"],
		["start", "launched"],
	] as const)(
		"current %s/%s metadata is role-authenticated and query-bound",
		(intent, phase) => {
			const f = initialStateFixture(intent, phase);
			expect(verifyExecutionInitialStateRequest(f.request, f.expected)).toEqual(
				f.request,
			);
			expect(
				verifyExecutionInitialStateResponse(f.response, f.request, f.expected),
			).toEqual(f.response);
			expect(f.response).not.toHaveProperty("permit");
			expect(f.response).not.toHaveProperty("owner");
			expect(JSON.stringify(f.response)).not.toContain(f.config.token);
		},
	);
	test("hash commits full signed QUERY and old recovery wire cannot substitute", () => {
		const f = initialStateFixture();
		expect(executionInitialStateRequestHash(f.request)).toBe(
			executionCanonicalHash("execution-initial-state-query", f.request),
		);
		expect(executionInitialStateRequestHash(f.request)).not.toBe(
			executionCanonicalHash(
				"execution-initial-state-query",
				unsigned(f.request),
			),
		);
		for (const patch of [
			{ purpose: "execution-recovery" },
			{ authorityClass: "platform-proof-request" },
			{ intent: "read" },
			{ expected: f.facts },
			{ config: f.configBytes },
		]) {
			expect(() =>
				signExecutionInitialStateRequest(
					{ ...unsigned(f.request), ...patch },
					f.platformPrivate,
				),
			).toThrow();
		}
	});
	test("requires own enrolled Source origin instead of trusting returned API URL", () => {
		const f = initialStateFixture();
		for (const sourceOrigin of [
			"https://different.invalid",
			"http://backend-fixture.invalid",
			"https://backend-fixture.invalid/path",
		]) {
			expect(() =>
				verifyExecutionInitialStateResponse(f.response, f.request, {
					...f.expected,
					sourceOrigin,
				}),
			).toThrow();
		}
		const { sourceOrigin: _origin, ...missing } = f.expected;
		expect(() =>
			verifyExecutionInitialStateResponse(f.response, f.request, missing),
		).toThrow();
		const response = signExecutionInitialStateResponse(
			{
				...unsigned(f.response),
				facts: { ...f.facts, apiUrl: "https://different.invalid" },
			},
			f.backendPrivate,
		);
		expect(() =>
			verifyExecutionInitialStateResponse(response, f.request, f.expected),
		).toThrow();
	});
	test("retains ORIGINAL250ms query window through current response", () => {
		const f = initialStateFixture();
		expect(() =>
			signExecutionInitialStateRequest(
				{ ...unsigned(f.request), expiresAt: f.at + 251 },
				f.platformPrivate,
			),
		).toThrow();
		for (const now of [f.at - 1, f.at + 250]) {
			expect(() =>
				verifyExecutionInitialStateRequest(f.request, { ...f.expected, now }),
			).toThrow();
			expect(() =>
				verifyExecutionInitialStateResponse(f.response, f.request, {
					...f.expected,
					now,
				}),
			).toThrow();
		}
		expect(
			verifyExecutionInitialStateRequest(f.request, {
				...f.expected,
				now: f.at,
			}),
		).toEqual(f.request);
		expect(() =>
			signExecutionInitialStateResponse(
				{ ...unsigned(f.response), expiresAt: f.at + 251 },
				f.backendPrivate,
			),
		).toThrow();
		expect(() =>
			signExecutionInitialStateResponse(
				{ ...unsigned(f.response), issuedAt: f.at - 1 },
				f.backendPrivate,
			),
		).toThrow();
	});
	test.each(["platform-request", "backend-response"] as const)(
		"revoked or ambiguous current %s key cannot authenticate witness",
		(role) => {
			const f = initialStateFixture(),
				trust = structuredClone(f.trust);
			trust.keys.find((key) => key.role === role)!.status = "revoked";
			expect(() =>
				verifyExecutionInitialStateResponse(f.response, f.request, {
					...f.expected,
					trust,
				}),
			).toThrow();
			const duplicate = structuredClone(f.trust);
			duplicate.keys.push(
				structuredClone(duplicate.keys.find((key) => key.role === role)!),
			);
			expect(() =>
				verifyExecutionInitialStateResponse(f.response, f.request, {
					...f.expected,
					trust: duplicate,
				}),
			).toThrow();
		},
	);
	test("backend and platform roles cannot substitute or share a public-key alias", () => {
		const f = initialStateFixture();
		const query = signExecutionInitialStateRequest(
			unsigned(f.request),
			f.backendPrivate,
		);
		expect(() =>
			verifyExecutionInitialStateRequest(query, f.expected),
		).toThrow();
		const response = signExecutionInitialStateResponse(
			unsigned(f.response),
			f.platformPrivate,
		);
		expect(() =>
			verifyExecutionInitialStateResponse(response, f.request, f.expected),
		).toThrow();
		const trust = structuredClone(f.trust);
		trust.keys.find((key) => key.role === "backend-response")!.publicKey =
			trust.keys.find((key) => key.role === "platform-request")!.publicKey;
		expect(() =>
			verifyExecutionInitialStateResponse(f.response, f.request, {
				...f.expected,
				trust,
			}),
		).toThrow();
	});
	test("PROVISION is unarmed; START binds actual durable original commitment", () => {
		const f = initialStateFixture("provision");
		expect(() =>
			signExecutionInitialStateRequest(
				{ ...unsigned(f.request), originalStartCommitment: f.commitment },
				f.platformPrivate,
			),
		).toThrow();
		expect(() =>
			signExecutionInitialStateResponse(
				{
					...unsigned(f.response),
					facts: {
						...f.facts,
						phase: "starting",
						startingCommitment: f.commitment,
					},
				},
				f.backendPrivate,
			),
		).toThrow();
		const start = initialStateFixture();
		expect(() =>
			signExecutionInitialStateRequest(
				{ ...unsigned(start.request), originalStartCommitment: null },
				start.platformPrivate,
			),
		).toThrow();
		expect(() =>
			signExecutionInitialStateResponse(
				{
					...unsigned(start.response),
					facts: {
						...start.facts,
						startingCommitment: {
							...start.commitment,
							requestHash: "0".repeat(64),
						},
					},
				},
				start.backendPrivate,
			),
		).toThrow();
		expect(() =>
			signExecutionInitialStateResponse(
				{
					...unsigned(start.response),
					facts: {
						...start.facts,
						phase: "registered",
						startingCommitment: null,
					},
				},
				start.backendPrivate,
			),
		).toThrow();
	});
	test("facts and fresh nonce/full query cannot be replaced even by a valid signer", () => {
		const f = initialStateFixture();
		for (const patch of [
			{ nonce: Buffer.alloc(32, 7).toString("base64url") },
			{ requestHash: "0".repeat(64) },
			{
				facts: {
					...f.facts,
					initial: { ...f.initial, registrationReceiptId: "0".repeat(64) },
				},
			},
			{ facts: { ...f.facts, permission: true } },
		]) {
			expect(() =>
				signExecutionInitialStateResponse(
					{ ...unsigned(f.response), ...patch },
					f.backendPrivate,
				),
			).toThrow();
		}
		const other = signExecutionInitialStateRequest(
			{
				...unsigned(f.request),
				nonce: Buffer.alloc(32, 8).toString("base64url"),
			},
			f.platformPrivate,
		);
		expect(() =>
			verifyExecutionInitialStateResponse(f.response, other, f.expected),
		).toThrow();
	});
	test("getters and raw duplicate keys are denied before observable access", () => {
		const f = initialStateFixture();
		let reads = 0;
		const expected = { ...f.expected };
		Object.defineProperty(expected, "trust", {
			enumerable: true,
			get() {
				reads++;
				return f.trust;
			},
		});
		expect(() =>
			verifyExecutionInitialStateRequest(f.request, expected),
		).toThrow();
		expect(reads).toBe(0);
		const raw = executionSignedBytes(f.request).toString("utf8");
		expect(() =>
			verifyExecutionInitialStateRequest(
				raw.replace("{", '{"version":1,'),
				f.expected,
			),
		).toThrow();
		const response = { ...f.response };
		Object.defineProperty(response, "facts", {
			enumerable: true,
			get() {
				reads++;
				return f.facts;
			},
		});
		expect(() =>
			verifyExecutionInitialStateResponse(response, f.request, f.expected),
		).toThrow();
		expect(reads).toBe(0);
	});
}
stateTests();
