import { SANDBOX_MACHINE_TYPE_NOT_ALLOWED } from "@meetploy/shared";

import { redactCredentials } from "./log.js";

/**
 * A provider failure whose message the runtime wrote itself (operation, HTTP
 * status, error code, timeout), so it is safe to log. Never put a provider's
 * response body, a command or an environment value into it.
 */
export class SandboxProviderError extends Error {
	public constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SandboxProviderError";
	}
}

/**
 * A known provider machine did not start in time. Not used for a create call
 * without an answer: its outcome is unknown and has to be reconciled first.
 */
export class SandboxStartTimeoutError extends SandboxProviderError {
	public readonly code = "start_timeout";
	public constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SandboxStartTimeoutError";
	}
}

/** The provider rejected a create outright, so no machine exists. */
export class SandboxCreationRefusedError extends SandboxProviderError {}

/**
 * A create call was never answered, so a machine may exist that Ploy doesn't
 * know. Launching again repeats the same creation and adopts that machine.
 */
export class SandboxCreationPendingError extends Error {
	public constructor() {
		super(
			"Provider creation outcome is unknown; reconcile the same creation attempt before destruction",
		);
		this.name = "SandboxCreationPendingError";
	}
}

/**
 * The organization may not use the machine size it asked for. Thrown before
 * anything is started or written, so a stopped sandbox stays as it is.
 */
export class SandboxMachineTypeNotAllowedError extends Error {
	public readonly code = SANDBOX_MACHINE_TYPE_NOT_ALLOWED;
	public constructor(machineType: string) {
		super(
			`Machine type ${machineType} is not enabled for this organization. Nothing was started, and an existing sandbox keeps its files. Leave out machineType to use the normal size.`,
		);
		this.name = "SandboxMachineTypeNotAllowedError";
	}
}

export interface SandboxLaunchContext {
	sandboxId: string;
	projectId: string;
	containerId: string | null;
	provider: string;
	phase: "creation" | "receipt" | "environment" | "readiness";
}

export class SandboxLaunchError extends Error {
	public readonly code = "sandbox_initialization_failed";
	public constructor(
		cause: unknown,
		public readonly context: SandboxLaunchContext,
	) {
		super(
			"Sandbox initialization incomplete; reconcile the same sandbox before retrying",
			{ cause },
		);
		this.name = "SandboxLaunchError";
	}
}

function* errorChain(error: unknown): Generator<Error> {
	let current = error;
	for (let depth = 0; current instanceof Error && depth < 5; depth++) {
		yield current;
		current = current.cause;
	}
}

export function isStartTimeout(error: unknown): boolean {
	return [...errorChain(error)].some(
		(current) => current instanceof SandboxStartTimeoutError,
	);
}

function errorType(error: Error): string {
	const { code } = error as { code?: unknown };
	return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
		? `${error.name} ${code}`
		: error.name;
}

/**
 * Why a launch failed, for the log. Only messages of SandboxProviderError are
 * printed; any other error can carry private text, so only its type and system
 * error code are named.
 */
export function describeLaunchCause(error: SandboxLaunchError): string {
	const causes = [...errorChain(error.cause)];
	const known = causes.find(
		(current) => current instanceof SandboxProviderError,
	);
	if (known) {
		return redactCredentials(known.message);
	}
	return causes.map(errorType).join(": ") || "unknown";
}
