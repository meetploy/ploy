import { createHash } from "node:crypto";

import {
	executionSignedBytes,
	parseExecutionJson,
	shellQuote,
} from "@meetploy/sandbox-core";

import {
	executionInitialSupervisorSource,
	executionInitialSupervisorSha256,
	parseExecutionInitialSupervisorInput,
	parseExecutionInitialSupervisorObservation,
} from "./execution-initial-supervisor.js";

import type { ExecutionInitialSupervisorObservation } from "./execution-initial-supervisor.js";

const SOURCE_SHA256 =
	"4ecadec5e6a3cd4ef47dc10e4fe464cfa7fad6a725792f363eed1d79f2283dd3";
const MAX_BYTES = 16384;
function unknown(): never {
	throw new Error("EXECUTION_INITIAL_SUPERVISOR_CALL_UNKNOWN");
}
function checkKernel(): void {
	if (
		executionInitialSupervisorSha256 !== SOURCE_SHA256 ||
		createHash("sha256")
			.update(executionInitialSupervisorSource)
			.digest("hex") !== SOURCE_SHA256
	) {
		unknown();
	}
}
/** Pure public-metadata command, never authority. Host alone owns the known handle, Source proof, nonce, lock and original RAM/monotonic budget at actual exec. */
export function buildInitialSupervisorCommand(input: unknown): string {
	try {
		checkKernel();
		const parsed = parseExecutionInitialSupervisorInput(input),
			bytes = executionSignedBytes(parsed);
		if (bytes.length > MAX_BYTES) {
			return unknown();
		}
		return `/usr/bin/sudo -n /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/root /usr/local/bin/node --no-addons --use-openssl-ca -e ${shellQuote(executionInitialSupervisorSource)} ${shellQuote(bytes.toString("base64url"))}`;
	} catch {
		return unknown();
	}
}
/** Pure bound observation metadata only, never a permit or original owner/receipt adoption. Explicit wall time cannot replace Host or Root monotonic guards. */
export function parseInitialSupervisorResult(
	rawResult: unknown,
	input: unknown,
	now: number,
): ExecutionInitialSupervisorObservation {
	try {
		checkKernel();
		const q = parseExecutionInitialSupervisorInput(input);
		if (
			!Number.isSafeInteger(now) ||
			now < q.issuedAt ||
			now >= q.expiresAt ||
			(q.operation !== "observe" &&
				(now < q.startIssuedAt || now >= q.startExpiresAt))
		) {
			return unknown();
		}
		if (
			!rawResult ||
			typeof rawResult !== "object" ||
			Object.getPrototypeOf(rawResult) !== Object.prototype
		) {
			return unknown();
		}
		const descriptors = Object.getOwnPropertyDescriptors(rawResult);
		if (
			Reflect.ownKeys(rawResult).length !== 4 ||
			Object.keys(descriptors).sort().join(",") !==
				"exitCode,stderr,stdout,truncated" ||
			Object.values(descriptors).some(
				(d) => !Object.hasOwn(d, "value") || !d.enumerable,
			)
		) {
			return unknown();
		}
		const { stdout, stderr, exitCode, truncated } = Object.fromEntries(
			Object.entries(descriptors).map(([k, d]) => [k, d.value]),
		) as {
			stdout: unknown;
			stderr: unknown;
			exitCode: unknown;
			truncated: unknown;
		};
		if (
			typeof stdout !== "string" ||
			stdout.length > MAX_BYTES ||
			Buffer.byteLength(stdout) > MAX_BYTES ||
			stderr !== "" ||
			exitCode !== 0 ||
			truncated !== false
		) {
			return unknown();
		}
		const parsed = parseExecutionJson(stdout);
		if (JSON.stringify(parsed) !== stdout) {
			return unknown();
		}
		// jsonc-parser's duplicate-safe result has null prototypes; the frozen kernel guard requires ordinary JSON objects.
		const o = parseExecutionInitialSupervisorObservation(JSON.parse(stdout));
		if (
			o.sourceSha256 !== SOURCE_SHA256 ||
			o.operation !== q.operation ||
			o.startId !== q.startId ||
			o.requestHash !== q.requestHash ||
			o.initialDescriptorHash !== q.initialDescriptorHash ||
			o.initialAgentHash !== q.initialAgentHash ||
			o.runtimeSha256 !== q.runtimeSha256 ||
			o.challenge !== q.challenge ||
			o.issuedAt !== q.issuedAt ||
			o.expiresAt !== q.expiresAt ||
			!executionSignedBytes(o.actor).equals(executionSignedBytes(q.actor)) ||
			o.observedAt < q.issuedAt ||
			o.observedAt > now ||
			o.observedAt >= q.expiresAt ||
			(q.operation !== "observe" &&
				(o.observedAt < q.startIssuedAt || o.observedAt >= q.startExpiresAt)) ||
			(o.configSha256 !== null && o.configSha256 !== q.configSha256)
		) {
			return unknown();
		}
		if (o.phase === "started") {
			if (
				!o.process ||
				o.process.pid !== o.process.pgid ||
				o.process.pid > 2147483647 ||
				!/^[1-9][0-9]{0,31}$/.test(o.process.startTicks) ||
				o.configSha256 !== q.configSha256
			) {
				return unknown();
			}
		} else if (o.process !== null) {
			return unknown();
		}
		if (
			(o.phase === "reserved" && o.configSha256 !== null) ||
			((o.phase === "installed" || o.phase === "exited") &&
				o.configSha256 !== q.configSha256)
		) {
			return unknown();
		}
		if (
			(q.operation === "reserve" && o.phase !== "reserved") ||
			(q.operation === "install" && o.phase !== "installed") ||
			(q.operation === "start" && o.phase !== "started")
		) {
			return unknown();
		}
		return o;
	} catch {
		return unknown();
	}
}
