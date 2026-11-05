import { shellQuote } from "./docker.js";
import { validateProcessId } from "./process-start.js";

import type { SandboxStore } from "./manager.js";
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

export async function inspectSandbox(
	scope: SandboxScope,
	options: SandboxInspectOptions,
	dependencies: {
		store: Pick<SandboxStore, "find">;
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
	return result;
}
async function inspectRuntimeState(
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
