import { describe, expect, test, vi } from "vitest";

import { NATIVE_SETUP_DIAGNOSTIC_V1 as producer } from "@meetploy/shared";

import {
	observeGuestSetupDiagnostic,
	projectGuestSetupDiagnostic,
} from "./boat-setup-diagnostic.js";

import type {
	SetupDiagnosticRecipeIdentity,
	SetupDiagnosticState,
} from "./boat-setup-diagnostic.js";

const recipe: SetupDiagnosticRecipeIdentity = {
	operationId: "operation-fixture",
	sourceDigest: `sha256:${producer.entrySha256}`,
	runtimeBundleDigest: `sha256:${producer.runtimeSha256}`,
	artifacts: [
		{ name: producer.bodyName, sha256: `sha256:${producer.bodySha256}` },
		{
			name: producer.manifestName,
			sha256: `sha256:${producer.manifestSha256}`,
		},
		{ name: producer.runtimeName, sha256: `sha256:${producer.runtimeSha256}` },
		{
			name: producer.versionsName,
			sha256: `sha256:${producer.versionsSha256}`,
		},
	],
};
const state: SetupDiagnosticState = {
	operationId: recipe.operationId,
	phase: "setup",
	sandboxId: "bx_builder",
	artifactsUploaded: true,
};
const payload = (extra: Record<string, unknown> = {}) => ({
	version: 1,
	phase: "privilege_escalation",
	exitCode: 127,
	sourceSha256: producer.bodySha256,
	...extra,
});
const frame = (extra: Record<string, unknown> = {}) =>
	`${producer.prefix}${JSON.stringify(payload(extra))}`;
const observed = (setupError: unknown) => ({
	id: "bx_builder",
	setupStatus: "failed",
	setupError,
});
const parse = (detail: unknown) =>
	observeGuestSetupDiagnostic(recipe, state, observed(detail));

describe("source-bound guest-reported setup sentinel", () => {
	test("projects only the approved producer's complete final diagnostic frame", () => {
		const result = parse(
			`provider stderr includes private-token-fixture\n${frame()}\n`,
		);
		expect(result).toEqual({
			version: 1,
			kind: "guest-reported",
			producer: producer.producer,
			sourceSha256: producer.bodySha256,
			phase: "privilege_escalation",
			exitCode: 127,
		});
		expect(JSON.stringify(result)).not.toContain("private-token-fixture");
	});
	test.each([0, 1, 127, 255])(
		"accepts only canonical bounded numeric guest exits: %s",
		(exitCode) => {
			expect(parse(frame({ exitCode }))).toMatchObject({
				kind: "guest-reported",
				exitCode,
			});
		},
	);
	test("guest body completion cannot turn a contradictory provider failure into success", () => {
		const sandbox = observed(frame({ phase: "complete", exitCode: 0 }));
		expect(observeGuestSetupDiagnostic(recipe, state, sandbox)).toMatchObject({
			kind: "guest-reported",
			phase: "complete",
			exitCode: 0,
		});
		expect(sandbox.setupStatus).toBe("failed");
		expect(state.phase).toBe("setup");
	});
	test.each([
		undefined,
		null,
		{},
		"unstructured exit code 127: private-token-fixture",
		frame().slice(0, -1),
		`${frame()} `,
		`${frame()}\n\n`,
		`${frame()}\nnot-final`,
		`${frame()}\n${frame()}`,
		`prefix-${frame()}`,
		frame({ version: 2 }),
		frame({ phase: "not-an-approved-phase" }),
		frame({ exitCode: "127" }),
		frame({ exitCode: -1 }),
		frame({ exitCode: 256 }),
		frame({ exitCode: 1.5 }),
		frame({ sourceSha256: producer.entrySha256 }),
		frame({ sourceSha256: "f".repeat(64) }),
		frame({ secret: "private-token-fixture" }),
		frame().replace('"exitCode":127', '"exitCode":1e2'),
		frame().replace('"exitCode":127', '"exitCode":127.0'),
		frame().replace('"version":1', '"version":1,"version":1'),
		`${"x".repeat(9000)}\n${frame()}`,
	])(
		"malformed, ambiguous, unbound or oversized detail remains unknown: %j",
		(detail) => {
			expect(parse(detail)).toBeNull();
		},
	);
	test.each([
		{ operationId: "foreign-operation" },
		{ operationId: undefined },
		{ phase: "snapshot" },
		{ sandboxId: "bx_other" },
		{ sandboxId: undefined },
		{ artifactsUploaded: false },
	])(
		"requires the same retained operation and uploaded sandbox: %j",
		(extra) => {
			expect(
				observeGuestSetupDiagnostic(
					recipe,
					{ ...state, ...extra },
					observed(frame()),
				),
			).toBeNull();
		},
	);
	test.each([
		{ id: "bx_other", setupStatus: "failed", setupError: frame() },
		{ setupStatus: "failed", setupError: frame() },
		{ id: "bx_builder", setupStatus: "pending", setupError: frame() },
		{ id: "bx_builder", setupStatus: "running", setupError: frame() },
		{ id: "bx_builder", setupStatus: "done", setupError: frame() },
	])(
		"rejects missing, stale or contradictory provider correlation: %j",
		(sandbox) => {
			expect(observeGuestSetupDiagnostic(recipe, state, sandbox)).toBeNull();
		},
	);
	test.each([
		{ sourceDigest: `sha256:${"0".repeat(64)}` },
		{ runtimeBundleDigest: `sha256:${"0".repeat(64)}` },
		{ artifacts: recipe.artifacts.filter((a) => a.name !== producer.bodyName) },
		{ artifacts: [...recipe.artifacts, recipe.artifacts[0]] },
		{
			artifacts: recipe.artifacts.map((a) =>
				a.name === producer.manifestName
					? { ...a, sha256: `sha256:${"0".repeat(64)}` }
					: a,
			),
		},
	])(
		"unknown producers or changed approved artifact identities stay unknown: %j",
		(extra) => {
			expect(
				observeGuestSetupDiagnostic(
					{ ...recipe, ...extra },
					state,
					observed(frame()),
				),
			).toBeNull();
		},
	);
	test("does not read provider detail for an unknown producer", () => {
		const read = vi.fn(() => {
			throw new Error("must not read private provider detail");
		});
		const sandbox = {
			id: "bx_builder",
			setupStatus: "failed",
			get setupError() {
				return read();
			},
		};
		expect(
			observeGuestSetupDiagnostic(
				{ ...recipe, sourceDigest: `sha256:${"0".repeat(64)}` },
				state,
				sandbox,
			),
		).toBeNull();
		expect(read).not.toHaveBeenCalled();
	});
});

test("durable guest metadata projects only safe fields and remains source-bound", () => {
	const guest = {
		version: 1,
		kind: "guest-reported",
		producer: producer.producer,
		sourceSha256: producer.bodySha256,
		phase: "privilege_escalation",
		exitCode: 127,
	};
	expect(
		projectGuestSetupDiagnostic(recipe, {
			...guest,
			stderr: "private-token-fixture",
			rootVerified: true,
		}),
	).toEqual(guest);
	expect(
		projectGuestSetupDiagnostic(
			{ ...recipe, sourceDigest: `sha256:${"0".repeat(64)}` },
			guest,
		),
	).toBeNull();
	expect(
		projectGuestSetupDiagnostic(recipe, {
			...guest,
			kind: "provider-verified",
		}),
	).toBeNull();
});
test("a provider detail accessor is never invoked, even for the known tuple", () => {
	const read = vi.fn(() => {
		throw new Error("private-token-fixture");
	});
	const sandbox = {
		id: "bx_builder",
		setupStatus: "failed",
		get setupError() {
			return read();
		},
	};
	expect(observeGuestSetupDiagnostic(recipe, state, sandbox)).toBeNull();
	expect(read).not.toHaveBeenCalled();
});
test.each([
	frame().replace('"exitCode":127', '"exitCode":-0'),
	frame().replace("privilege_escalation", "\\u0070rivilege_escalation"),
])("noncanonical numeric or escaped spelling is unknown: %j", (detail) => {
	expect(parse(detail)).toBeNull();
});
