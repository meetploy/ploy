import { createHash } from "node:crypto";

import { BUILD_SANDBOX_PREFIX } from "@meetploy/shared";

import { shellQuote } from "./docker.js";
import { validateProcessId } from "./process-start.js";

import type { SandboxRecord, SandboxStore } from "./manager.js";
import type { SandboxRuntime, SandboxInspectionState } from "./runtime.js";
import type {
	SandboxInspectOptions,
	SandboxInspection,
	SandboxProcessInfo,
	SandboxScope,
} from "@meetploy/shared";

export function validateInspectionOptions(
	options: SandboxInspectOptions,
): void {
	if (!options || typeof options !== "object" || Array.isArray(options)) {
		throw new Error("inspect options must be an object");
	}
	if (options.processId !== undefined) {
		validateProcessId(options.processId);
	}
	if (options.run !== undefined && typeof options.run !== "boolean") {
		throw new Error("run must be a boolean");
	}
	if (
		options.markerPath !== undefined &&
		(typeof options.markerPath !== "string" ||
			!options.markerPath.startsWith("/") ||
			options.markerPath.length > 4096 ||
			options.markerPath.includes("\0") ||
			/[\uD800-\uDFFF]/u.test(options.markerPath))
	) {
		throw new Error(
			"markerPath must be an absolute valid path of at most 4096 characters without NUL",
		);
	}
}

/** Fixed read-only probe: EACCES/unsupported/intermediate errors are not absence. */
export function markerInspectionCommand(path: string): string {
	validateInspectionOptions({ markerPath: path });
	const program = [
		"import errno, os, sys",
		"try:",
		"    os.lstat(sys.argv[1])",
		"except OSError as error:",
		"    print('absent' if error.errno in (errno.ENOENT, errno.ENOTDIR) else 'unknown')",
		"else:",
		"    print('present')",
	].join("\n");
	// Absolute interpreter + isolated/no-bytecode mode: no PATH hooks, user modules, or cache writes.
	return `/usr/bin/python3 -I -B -c ${shellQuote(program)} ${shellQuote(path)}`;
}

/**
 * Names what the sandbox is doing now: its machine and the last use of it. Every
 * command, file operation and launch moves `lastActiveAt`, so the name stops
 * fitting as soon as anybody uses or resumes the sandbox.
 */
export function runOf(record: SandboxRecord): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				record.id,
				record.containerId,
				record.lastActiveAt.getTime(),
			]),
		)
		.digest("base64url");
}

/** Leases have their own stop, and a machine that is being created has no run yet. */
export const isStoppable = (record: SandboxRecord): boolean =>
	!record.protectedLease &&
	record.creationAttempt?.allocatedHandle !== null &&
	record.status !== "provisioning" &&
	!record.externalId.startsWith(BUILD_SANDBOX_PREFIX);

export async function inspectSandbox(
	scope: SandboxScope,
	options: SandboxInspectOptions,
	dependencies: {
		store: Pick<SandboxStore, "find" | "runs">;
		runtime: SandboxRuntime;
		peekProcess: (
			scope: SandboxScope,
			processId: string,
		) => Promise<SandboxProcessInfo | null>;
	},
): Promise<SandboxInspection> {
	validateInspectionOptions(options);
	const { store, runtime } = dependencies;
	const record = await store.find(scope);
	const result: SandboxInspection = {
		state: "unknown",
		knownStopped: false,
		reservation: "pending",
		process: null,
		markerPresent: null,
	};
	if (!record) {
		return {
			...result,
			state: "missing",
			reservation: "none",
		};
	}
	if (record.status === "destroyed") {
		return {
			...result,
			state: "destroyed",
			reservation: "destroyed",
		};
	}
	// An unresolved create can coexist with a stale previous handle. Never adopt or probe that generation.
	if (
		!record.containerId ||
		(record.creationAttempt && record.creationAttempt.allocatedHandle === null)
	) {
		return result;
	}
	result.reservation = "allocated";
	result.state = await inspectRuntimeState(runtime, record.containerId);
	result.knownStopped = result.state === "stopped";
	if (result.state !== "running") {
		return result;
	}
	if (options.processId !== undefined) {
		try {
			result.process = await dependencies.peekProcess(scope, options.processId);
		} catch {
			return {
				...result,
				state: "unknown",
				knownStopped: false,
				process: null,
				markerPresent: null,
			};
		}
	}
	if (options.markerPath !== undefined) {
		const latest = await inspectRuntimeState(runtime, record.containerId);
		if (latest !== "running") {
			return {
				...result,
				state: latest,
				knownStopped: latest === "stopped",
				process: null,
			};
		}
		try {
			const observed = await runtime.exec(
				record.containerId,
				markerInspectionCommand(options.markerPath),
				{ timeoutMs: 5000 },
			);
			if (
				!observed.truncated &&
				observed.exitCode === 0 &&
				observed.stderr.trim() === ""
			) {
				const value = observed.stdout.trim();
				result.markerPresent =
					value === "present" ? true : value === "absent" ? false : null;
			}
		} catch {
			result.markerPresent = null;
		}
	}
	// From the record that was read first: a use since then makes it unfit.
	return options.run && store.runs && isStoppable(record)
		? { ...result, run: runOf(record) }
		: result;
}
export async function inspectRuntimeState(
	runtime: SandboxRuntime,
	handle: string,
): Promise<SandboxInspectionState> {
	try {
		const state = runtime.inspectState
			? await runtime.inspectState(handle)
			: (await runtime.state(handle)) === "running"
				? "running"
				: "unknown";
		const validStates: readonly string[] = [
			"running",
			"stopped",
			"transitioning",
			"missing",
			"destroyed",
			"unknown",
		];
		return validStates.includes(state) ? state : "unknown";
	} catch {
		return "unknown";
	}
}
