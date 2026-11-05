import { spawnSync } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { executionSignedBytes, shellQuote } from "@meetploy/sandbox-core";

import { BoatRuntime } from "./boat-runtime.js";
import {
	buildInitialSupervisorCommand,
	parseInitialSupervisorResult,
} from "./execution-initial-supervisor-call.js";
import {
	executionInitialSupervisorSha256,
	executionInitialSupervisorSource,
} from "./execution-initial-supervisor.js";

import type {
	ExecutionInitialSupervisorInput,
	ExecutionInitialSupervisorObservation,
} from "./execution-initial-supervisor.js";
import type { BoatApi } from "@boatdev/sdk";

function input(
	operation: ExecutionInitialSupervisorInput["operation"] = "reserve",
): ExecutionInitialSupervisorInput {
	return {
		version: 1,
		operation,
		startId: "a".repeat(64),
		requestHash: "b".repeat(64),
		initialDescriptorHash: "c".repeat(64),
		actor: {
			taskId: "task",
			attemptId: "attempt",
			epoch: 1,
			bootId: "boot",
			conversationId: "chat",
			executionExpiresAt: 100000,
		},
		initialAgentHash: "d".repeat(64),
		sourceApiUrl: "https://source.invalid/execution",
		runtimeSha256: "e".repeat(64),
		configSha256: "f".repeat(64),
		configByteLength: 1024,
		startIssuedAt: 10000,
		startExpiresAt: 40000,
		issuedAt: 10000,
		expiresAt: 13000,
		challenge: Buffer.alloc(32, 1).toString("base64url"),
		stagingId: "12345678-1234-4234-8234-123456789abc",
	};
}
function observation(q = input()): ExecutionInitialSupervisorObservation {
	return {
		version: 1,
		sourceSha256: executionInitialSupervisorSha256,
		operation: q.operation,
		startId: q.startId,
		requestHash: q.requestHash,
		initialDescriptorHash: q.initialDescriptorHash,
		actor: q.actor,
		initialAgentHash: q.initialAgentHash,
		runtimeSha256: q.runtimeSha256,
		configSha256: q.operation === "reserve" ? null : q.configSha256,
		challenge: q.challenge,
		issuedAt: q.issuedAt,
		expiresAt: q.expiresAt,
		observedAt: 10001,
		phase:
			q.operation === "reserve"
				? "reserved"
				: q.operation === "install"
					? "installed"
					: "started",
		process:
			q.operation === "start" || q.operation === "observe"
				? { pid: 123, startTicks: "456", pgid: 123 }
				: null,
	};
}
function result(o = observation()) {
	return {
		stdout: JSON.stringify(o),
		stderr: "",
		exitCode: 0,
		truncated: false,
	};
}
function bindingTests() {
	it("builds only fixed root transport and public metadata", () => {
		expect(buildInitialSupervisorCommand(input())).toContain(
			"/usr/bin/sudo -n /usr/bin/env -i",
		);
		expect(() =>
			buildInitialSupervisorCommand({ ...input(), config: "PRIVATE" }),
		).toThrow("EXECUTION_INITIAL_SUPERVISOR_CALL_UNKNOWN");
	});
	it("binds an exact reserve response and rejects a foreign challenge", () => {
		const q = input();
		expect(
			parseInitialSupervisorResult(result(observation(q)), q, 10002),
		).toEqual(observation(q));
		expect(() =>
			parseInitialSupervisorResult(
				result({
					...observation(q),
					challenge: Buffer.alloc(32, 2).toString("base64url"),
				}),
				q,
				10002,
			),
		).toThrow("EXECUTION_INITIAL_SUPERVISOR_CALL_UNKNOWN");
	});
}
describe("pure initial supervisor call binding", bindingTests);
function rejects(raw: unknown, q: unknown = input(), now = 10002): void {
	expect(() => parseInitialSupervisorResult(raw, q, now)).toThrow(
		"EXECUTION_INITIAL_SUPERVISOR_CALL_UNKNOWN",
	);
}
function commandTests() {
	it("shell-quotes exactly two arguments and no private payload or custom path", () => {
		const q = input(),
			command = buildInitialSupervisorCommand(q),
			prefix =
				"/usr/bin/sudo -n /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/root /usr/local/bin/node --no-addons --use-openssl-ca -e ";
		expect(command.startsWith(prefix)).toBe(true);
		const parsed = spawnSync(
			"/bin/sh",
			["-c", `set -- ${command.slice(prefix.length)}; printf '%s\\0' "$@"`],
			{ encoding: "utf8", timeout: 2000 },
		);
		expect(parsed.status).toBe(0);
		const [source, encoded, end] = parsed.stdout.split("\0");
		expect(source).toBe(executionInitialSupervisorSource);
		expect(end).toBe("");
		expect(encoded).toBe(executionSignedBytes(q).toString("base64url"));
		expect(command).toBe(
			prefix +
				shellQuote(executionInitialSupervisorSource) +
				" " +
				shellQuote(executionSignedBytes(q).toString("base64url")),
		);
		expect(command).not.toContain(q.sourceApiUrl);
		for (const patch of [
			{ config: "PRIVATE-TOKEN" },
			{ command: "evil" },
			{ path: "/tmp/evil" },
			{ source: "evil" },
			{ handle: "bx_else" },
			{ actor: { ...q.actor, epoch: 2 } },
			{ stagingId: "../evil" },
		]) {
			expect(() => buildInitialSupervisorCommand({ ...q, ...patch })).toThrow(
				"EXECUTION_INITIAL_SUPERVISOR_CALL_UNKNOWN",
			);
		}
	});
	it("does not invoke accessors in either input or raw transport result", () => {
		let touched = false;
		const q = input();
		Object.defineProperty(q, "actor", {
			enumerable: true,
			get() {
				touched = true;
				throw Error("PRIVATE");
			},
		});
		expect(() => buildInitialSupervisorCommand(q)).toThrow(
			"EXECUTION_INITIAL_SUPERVISOR_CALL_UNKNOWN",
		);
		expect(touched).toBe(false);
		const r = result();
		Object.defineProperty(r, "stdout", {
			enumerable: true,
			get() {
				touched = true;
				throw Error("PRIVATE");
			},
		});
		rejects(r);
		expect(touched).toBe(false);
	});
}
function echoTests() {
	const patches: Record<string, unknown>[] = [
		{ sourceSha256: "0".repeat(64) },
		{ operation: "observe" },
		{ startId: "0".repeat(64) },
		{ requestHash: "0".repeat(64) },
		{ initialDescriptorHash: "0".repeat(64) },
		{ initialAgentHash: "0".repeat(64) },
		{ runtimeSha256: "0".repeat(64) },
		{ configSha256: "0".repeat(64) },
		{ challenge: Buffer.alloc(32, 2).toString("base64url") },
		{ issuedAt: 9999 },
		{ expiresAt: 13001 },
		{ version: 2 },
		{ extra: true },
		...Object.entries(input().actor).map(([key, value]) => ({
			actor: {
				...input().actor,
				[key]: typeof value === "number" ? value + 1 : "other",
			},
		})),
	];
	it.each(patches)("rejects a foreign echo %j", (patch) => {
		rejects({
			...result(),
			stdout: JSON.stringify({ ...observation(), ...patch }),
		});
	});
	it.each(["reserve", "install", "start"] as const)(
		"accepts exact %s completion metadata",
		(operation) => {
			const q = input(operation);
			expect(
				parseInitialSupervisorResult(result(observation(q)), q, 10002),
			).toEqual(observation(q));
		},
	);
}
function malformedTests() {
	it.each([
		{ exitCode: 1 },
		{ exitCode: 124 },
		{ exitCode: -1 },
		{ exitCode: "0" },
		{ truncated: true },
		{ truncated: undefined },
		{ stderr: "PRIVATE-CAUSE" },
		{ stderr: "x".repeat(20000) },
		{ stdout: "x".repeat(16385) },
		{ stdout: "é".repeat(10000) },
		{ stdout: "" },
		{ stdout: "null" },
		{ stdout: "{}" },
		{ stdout: "[1]" },
		{ stdout: 1 },
		{ extra: true },
	])("rejects unsafe transport %j", (patch) => {
		rejects({ ...result(), ...patch });
	});
	it("rejects duplicate keys, non-compact output and malformed Unicode before accepting metadata", () => {
		const r = result();
		for (const stdout of [
			r.stdout + "\n",
			" " + r.stdout,
			r.stdout.replace('"version":1', '"version":1,"version":1'),
			r.stdout.replace('"taskId":"task"', '"taskId":"task","taskId":"task"'),
			r.stdout.replace('"taskId":"task"', '"taskId":"\\ud800"'),
		]) {
			rejects({ ...r, stdout });
		}
	});
	it("does not expose raw failure values or causes", () => {
		try {
			parseInitialSupervisorResult(
				{ ...result(), stderr: "PRIVATE-TOKEN" },
				input(),
				10002,
			);
			throw Error("accepted");
		} catch (error) {
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toBe(
				"EXECUTION_INITIAL_SUPERVISOR_CALL_UNKNOWN",
			);
			expect((error as Error).cause).toBeUndefined();
			expect(String(error)).not.toContain("PRIVATE");
		}
	});
}
function clockTests() {
	it.each([9999, 13000, 13001, Number.NaN, Infinity, -1, 10001.5])(
		"rejects invalid or outside-fresh now %s",
		(now) => {
			rejects(result(), input(), now);
		},
	);
	it.each([9999, 10003, 13000])(
		"rejects impossible observedAt %s",
		(observedAt) => {
			rejects(result({ ...observation(), observedAt }));
		},
	);
	it("rejects an observation before the original start even when the fresh window began earlier", () => {
		const q = { ...input(), issuedAt: 9000, expiresAt: 12000 };
		rejects(result({ ...observation(q), observedAt: 9999 }), q, 10001);
	});
	it("accepts readonly exact metadata after original execution expiry but never a fresh effect", () => {
		const q = { ...input("observe"), issuedAt: 120000, expiresAt: 123000 };
		const o = { ...observation(q), observedAt: 120001 };
		expect(parseInitialSupervisorResult(result(o), q, 120002)).toEqual(o);
		for (const operation of ["reserve", "install", "start"] as const) {
			const effect = { ...q, operation };
			rejects(
				result({ ...observation(effect), observedAt: 120001 }),
				effect,
				120002,
			);
		}
		rejects(result(o), q, 123000);
	});
}
function phaseTests() {
	it.each(["reserved", "installed", "started", "exited", "unknown"] as const)(
		"accepts bound readonly phase %s",
		(phase) => {
			const q = input("observe"),
				o = {
					...observation(q),
					phase,
					configSha256: phase === "reserved" ? null : q.configSha256,
					process:
						phase === "started"
							? { pid: 123, startTicks: "456", pgid: 123 }
							: null,
				};
			expect(parseInitialSupervisorResult(result(o), q, 10002)).toEqual(o);
		},
	);
	const patches: Record<string, unknown>[] = [
		{ phase: "started", process: null },
		{ phase: "started", configSha256: null },
		{ phase: "started", process: { pid: 123, startTicks: "456", pgid: 124 } },
		{
			phase: "started",
			process: { pid: 2147483648, startTicks: "456", pgid: 2147483648 },
		},
		...["0", "0456", "-1", "1".repeat(33)].map((startTicks) => ({
			process: { pid: 123, startTicks, pgid: 123 },
		})),
		{ phase: "exited", process: { pid: 123, startTicks: "456", pgid: 123 } },
		{ phase: "reserved", configSha256: "f".repeat(64), process: null },
		{ phase: "installed", configSha256: null, process: null },
		{ phase: "exited", configSha256: null, process: null },
	];
	it.each(patches)("rejects inconsistent phase/process %j", (patch) => {
		const q = input("observe");
		rejects(
			{ ...result(), stdout: JSON.stringify({ ...observation(q), ...patch }) },
			q,
		);
	});
	it("never converts unknown or a different phase into an effect completion", () => {
		for (const operation of ["reserve", "install", "start"] as const) {
			const q = input(operation);
			rejects(
				result({ ...observation(q), phase: "unknown", process: null }),
				q,
			);
		}
	});
}
function boatTests() {
	it("uses actual BoatRuntime.exec once on the supplied owned fixture handle, without extra API/file operations", async () => {
		const q = input(),
			command = buildInitialSupervisorCommand(q),
			reply = result(observation(q));
		const invoke = vi.fn(async () => ({
			...reply,
			success: true,
			timedOut: false,
			stdoutTruncated: false,
			stderrTruncated: false,
		}));
		const api = new Proxy(
			{ command: invoke },
			{
				get(target, key) {
					if (key !== "command") {
						throw Error("Unexpected fixture API operation");
					}
					return target.command;
				},
			},
		) as unknown as BoatApi;
		const runtime = new BoatRuntime({
			api,
			apiKey: "PUBLIC-FAKE-KEY",
			basePath: "http://127.0.0.1:9",
		});
		const raw = await runtime.exec("bx_ownedfixture", command, {
			timeoutMs: 2500,
		});
		expect(parseInitialSupervisorResult(raw, q, 10002)).toEqual(observation(q));
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(invoke.mock.calls[0]).toHaveLength(2);
		const args = invoke.mock.calls[0] as unknown as [
			{
				sandboxId: string;
				commandRequest: { command: string; timeoutSeconds: number };
			},
			unknown,
		];
		expect(args[0]).toEqual({
			sandboxId: "bx_ownedfixture",
			commandRequest: { command, timeoutSeconds: 3 },
		});
	});
	it("does not retry an actual BoatRuntime command rejection", async () => {
		const invoke = vi.fn(async () => {
			throw Error("PUBLIC-SYNTHETIC-FAILURE");
		});
		const api = { command: invoke } as unknown as BoatApi;
		const runtime = new BoatRuntime({
			api,
			apiKey: "PUBLIC-FAKE",
			basePath: "http://127.0.0.1:9",
		});
		await expect(
			runtime.exec("bx_ownedfixture", buildInitialSupervisorCommand(input()), {
				timeoutMs: 2500,
			}),
		).rejects.toThrow();
		expect(invoke).toHaveBeenCalledTimes(1);
	});
}
describe("fixed command", commandTests);
describe("exact public echoes", echoTests);
describe("untrusted transport", malformedTests);
describe("original and fresh clocks", clockTests);
describe("metadata phase semantics", phaseTests);
describe(
	"actual BoatRuntime with owned fake API only, not provider proof",
	boatTests,
);
