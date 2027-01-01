/**
 * Hosted "boat" sandbox runtime (https://docs.boat.dev). Implements the
 * SandboxRuntime interface against the Boat public API so admins can run
 * sandboxes on Boat's managed cloud computers instead of the default local Docker
 * backend. Selected via SANDBOX_PROVIDER=boat; requires BOAT_API_KEY.
 *
 * Provider notes vs. Docker:
 *  - No separate volume: a Boat sandbox is itself the persistent unit. stop()
 *    archives it and launch() resumes it, so the filesystem survives
 *    suspend/resume. destroy() permanently deletes it, snapshots included.
 *  - Synchronous commands are capped at 600s server-side, matching Ploy's
 *    platform-wide SANDBOX_MAX_EXEC_MS. Long-running work uses startProcess(),
 *    which runs as a Boat detached command.
 *  - Network isolation/hardening are the provider's responsibility, so the
 *    Docker-only network/harden launch fields are ignored, as is the image.
 *    Preinstalled tooling comes from an optional Boat template (a named
 *    snapshot, BOAT_TEMPLATE) instead; see boat-template.ts.
 *  - Sandboxes run customer code, so they never receive the Boat account's own
 *    environment (GitHub token, secrets, agent logins): every create and resume
 *    passes noEnv.
 */
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
	BoatApi,
	Configuration,
	ResponseError,
	streamCommand,
	type CommandResponse,
	type CreateSandboxRequestTypeEnum,
	type InitOverrideFunction,
	type LimitsResponse,
	type ResumeRequestTypeEnum,
	type Sandbox,
} from "@boatdev/sdk";
import { Agent, fetch as undiciFetch } from "undici";

import { recordPlatformOperation } from "@meetploy/instrumentation";
import {
	defaultLogger,
	SANDBOX_MAX_EXEC_MS,
	SandboxOutputBuffer,
	shellQuote,
	type SandboxLogger,
	remainingLeaseTtlSeconds,
	PrivateProfileError,
	SandboxCreationRefusedError,
	SandboxProviderError,
	SandboxStartTimeoutError,
} from "@meetploy/sandbox-core";
import {
	isPrivateIpAddress,
	isSandboxMachineType,
	type SandboxResourceRecord,
} from "@meetploy/shared";

import {
	boundArtifactStream,
	DEFAULT_TRANSFER_BYTES,
	downloadChunkedArtifact,
} from "./boat-artifact.js";
import { isBoatFileWriteAck } from "./boat-file-write-ack.js";
import { toResourceRecord } from "./boat-resource-record.js";

import type {
	RuntimeExecOptions,
	RuntimeExecResult,
	RuntimeExecStream,
	RuntimeLaunchSpec,
	RuntimeStartCheck,
	SandboxRuntime,
	SandboxRuntimeState,
	RuntimeDeletionReceipt,
} from "@meetploy/sandbox-core";

const DEFAULT_BASE_PATH = "https://boat.dev/api/v1";
/** Boat's server-side cap on a synchronous command. */
const MAX_COMMAND_SECONDS = Math.min(600, SANDBOX_MAX_EXEC_MS / 1000);
const DEFAULT_READY_TIMEOUT_MS = 180_000;
const DEFAULT_TTL_SECONDS = 24 * 60 * 60;
/** Name prefix marking the Boat sandboxes this control plane created. */
export const SANDBOX_NAME_PREFIX = "ploy-sbx-";
const CONTROL_TIMEOUT_MS = 30_000;
/**
 * Creating or resuming a sandbox from the multi-GB build template can take Boat
 * longer than a control call, especially with several builds starting at once.
 * Aborting at the control deadline failed those launches while Boat kept
 * creating the machine.
 */
export const PROVISION_TIMEOUT_MS = 120_000;
/** Client-side slack on top of Boat's own command timeout before giving up. */
const COMMAND_GRACE_MS = 30_000;
const DELETE_SETTLE_TIMEOUT_MS = 60_000;
/**
 * Total time of a deletion whose caller wants a receipt, the request included:
 * the API gives up after 45 s.
 */
const CONFIRM_ERASURE_TIMEOUT_MS = 25_000;
const MAX_ENV_VARS = 100;
const MAX_ENV_BYTES = 64 * 1024;
const RESERVED_ENV =
	/^(ASCII_.*|BOAT_ID|AGENT_ID|PRODUCT_MODE|ENVIRONMENT_ID|SERVICE_PREVIEW_TOKEN|BOAT_CLI_TOKEN)$/;
const STOP_SETTLE_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 1000;
const CREATION_POLL_INTERVAL_MS = 3000;
/** Allowed difference between Boat's clock and ours. */
const CLOCK_SKEW_MS = 60_000;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RUNNING_STATES: ReadonlySet<string> = new Set([
	"ready",
	"idle",
	"running",
]);
/** States that end readiness polling; an existing errored disk is preserved. */
const DEAD_STATES: ReadonlySet<string> = new Set([
	"missing",
	"error",
	"cancelled",
]);
/** Boat's files API only accepts paths under the sandbox user's home. */
const HOME_DIR = "/home/user";
/** Holds secret and per-command env files; relative to HOME_DIR. */
const PRIVATE_DIR = ".ploy";

export interface BoatRuntimeOptions {
	logger?: SandboxLogger;
	/** Boat API key. Defaults to BOAT_API_KEY. */
	apiKey?: string;
	/** API base URL. Defaults to BOAT_BASE_URL or the public endpoint. */
	basePath?: string;
	/**
	 * Auto-archive TTL for created and resumed sandboxes. Boat counts it from the
	 * create/resume, not from activity, so it is a backstop for sandboxes Ploy
	 * lost track of; the idle sweeper governs normal suspends. Defaults to
	 * BOAT_TTL_SECONDS (0 disables), else 24 hours.
	 */
	ttlSeconds?: number | null;
	/** Boat organization (wallet) sandboxes are created in. Defaults to BOAT_ORG. */
	org?: string;
	/**
	 * Expected snapshot id of BOAT_TEMPLATE. When set, launches are refused if the
	 * named template no longer points at it. Defaults to BOAT_TEMPLATE_SNAPSHOT_ID.
	 */
	templateSnapshotId?: string;
	/** Machine size for new sandboxes. Defaults to BOAT_MACHINE_TYPE or Boat's default. */
	machineType?: CreateSandboxRequestTypeEnum;
	/**
	 * Named snapshot new sandboxes start from, for preinstalled tooling.
	 * Defaults to BOAT_TEMPLATE; unset starts from Boat's stock machine.
	 */
	template?: string;
	/** How long to wait for a sandbox to become ready after create/resume. */
	readyTimeoutMs?: number;
	/** Preconfigured client (tests); defaults to one built from the options. */
	api?: BoatApi;
	/** Without it, a deletion that Boat refuses is a failed one. */
	deletionRefusals?: BoatDeletionRefusals;
}

/** Ploy's own record of the machines Boat refused to delete. */
export interface BoatDeletionRefusals {
	record: (handle: string, recordId: string) => Promise<void>;
	/** No-op for a machine without an open refusal. */
	resolve: (
		handle: string,
		resolution: "accepted" | "not_found",
	) => Promise<void>;
	/** First refusal of the record's machines that is still open. */
	openSince: (recordId: string) => Promise<Date | undefined>;
}

/**
 * Build the shell command sent to Boat. Boat records command text, so
 * per-command env never goes into it: it is written to a private file that the
 * command sources and deletes first (see BoatRuntime.prepare). Boat's command
 * `cwd` param only accepts paths relative to the work directory, so cwd is
 * handled with `cd`, which accepts absolute paths too.
 */
function buildShellCommand(
	command: string,
	cwd: string | undefined,
	envFile?: string,
): string {
	let cmd = command;
	if (cwd && cwd !== ".") {
		cmd = `cd ${shellQuote(cwd)} && ${cmd}`;
	}
	if (envFile) {
		const file = shellQuote(envFile);
		cmd = `set -a; . ${file}; set +a; rm -f ${file}; ${cmd}`;
	}
	return cmd;
}

/**
 * Live command stream over Boat's NDJSON command stream. The command is started
 * lazily when onClose is registered (callers register it last); kill() aborts
 * the request.
 */
class BoatExecStream implements RuntimeExecStream {
	private stdoutCb?: (chunk: Buffer) => void;
	private stderrCb?: (chunk: Buffer) => void;
	private errorCb?: (error: Error) => void;
	private closeCb?: () => void;
	private finished = false;
	private readonly abort = new AbortController();

	constructor(
		private readonly api: BoatApi,
		private readonly sandboxId: string,
		private readonly command: () => Promise<string>,
		private readonly timeoutSeconds: number,
	) {}

	onStdout(cb: (chunk: Buffer) => void): void {
		this.stdoutCb = cb;
	}

	onStderr(cb: (chunk: Buffer) => void): void {
		this.stderrCb = cb;
	}

	onError(cb: (error: Error) => void): void {
		this.errorCb = cb;
	}

	onClose(cb: () => void): void {
		this.closeCb = cb;
		void this.start();
	}

	kill(): void {
		this.abort.abort();
		this.close();
	}

	private async start(): Promise<void> {
		try {
			const command = await this.command();
			for await (const frame of streamCommand(
				this.api,
				this.sandboxId,
				command,
				{
					timeoutSeconds: this.timeoutSeconds,
					signal: AbortSignal.any([
						this.abort.signal,
						commandDeadline(this.timeoutSeconds),
					]),
				},
			)) {
				if (this.finished) {
					return;
				}
				if (frame.type === "stdout" && frame.data) {
					this.stdoutCb?.(Buffer.from(frame.data));
				} else if (frame.type === "stderr" && frame.data) {
					this.stderrCb?.(Buffer.from(frame.data));
				} else if (frame.type === "error") {
					throw new Error(
						`boat command stream failed: ${frame.message ?? frame.error ?? "unknown error"}`,
					);
				}
			}
			this.close();
		} catch (error) {
			if (this.finished) {
				return;
			}
			this.finished = true;
			this.errorCb?.(error instanceof Error ? error : new Error(String(error)));
		}
	}

	private close(): void {
		if (this.finished) {
			return;
		}
		this.finished = true;
		this.closeCb?.();
	}
}

type BoatState = Sandbox["state"] | "missing";

const PRIVATE_HOST_SUFFIXES = [".local", ".internal", ".svc", ".lan", ".home"];
const IPV4_LITERAL = /^\d+\.\d+\.\d+\.\d+$/;

/**
 * Whether a URL is only reachable inside the control plane's own network (a
 * compose service name, a cluster-local name, a private IP). Boat machines run
 * on the public internet, so URLs injected into them, such as the AI gateway,
 * must be publicly reachable.
 */
export function isPrivateUrl(url: string): boolean {
	let hostname: string;
	try {
		hostname = new URL(url).hostname.toLowerCase();
	} catch {
		return true;
	}
	if (hostname.startsWith("[") || IPV4_LITERAL.test(hostname)) {
		return isPrivateIpAddress(hostname);
	}
	return (
		hostname === "localhost" ||
		!hostname.includes(".") ||
		PRIVATE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
	);
}

/**
 * A synchronous Boat command only responds once it finishes, and a streamed one
 * can go quiet for minutes; undici's default 300s header/body timeouts would
 * abort both well before the 10-minute command cap, which Boat enforces
 * server-side. Artifact streams also need to outlive control calls. Commands
 * and artifacts use their caller's deadline; creating or resuming a sandbox
 * gets the provisioning deadline; other calls get a 30s deadline.
 */
const streamingDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
const COMMAND_PATH = /\/sandboxes\/[^/]+\/commands(\?|$)/;
const ARTIFACT_PATH = /\/sandboxes\/[^/]+\/artifacts$/;
/** `POST /sandboxes` (create) and `POST /sandboxes/{id}/resume`. */
const PROVISION_PATH = /\/sandboxes(\/[^/]+\/resume)?$/;
const boatFetch = ((input: string, init?: RequestInit) => {
	const path = new URL(input).pathname;
	const isCommand = COMMAND_PATH.test(path) && init?.method === "POST";
	const isArtifact = ARTIFACT_PATH.test(path) && init?.method === "GET";
	const isStreaming = isCommand || isArtifact;
	const isProvision = PROVISION_PATH.test(path) && init?.method === "POST";
	let deadline: AbortSignal | undefined;
	if (!isStreaming) {
		deadline = AbortSignal.timeout(
			isProvision ? PROVISION_TIMEOUT_MS : CONTROL_TIMEOUT_MS,
		);
	} else if (isArtifact && !init?.signal) {
		deadline = AbortSignal.timeout(SANDBOX_MAX_EXEC_MS);
	}
	const signals = [init?.signal ?? undefined, deadline].filter(
		(signal): signal is AbortSignal => signal !== undefined,
	);
	return undiciFetch(input, {
		...(init as Parameters<typeof undiciFetch>[1]),
		signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
		...(isStreaming ? { dispatcher: streamingDispatcher } : {}),
	});
}) as unknown as typeof fetch;

/**
 * Short description of a Boat API error: HTTP status and Boat's error code, or
 * for a request that never got a response (the SDK's opaque FetchError) its
 * underlying cause, such as a timeout or a connection reset.
 */
export async function describeBoatError(error: unknown): Promise<string> {
	if (!(error instanceof ResponseError)) {
		const parts: string[] = [];
		let current: unknown = error;
		for (let depth = 0; depth < 4 && current !== undefined; depth++) {
			if (!(current instanceof Error)) {
				parts.push(String(current));
				break;
			}
			parts.push(
				depth > 0 && current.name !== "Error"
					? `${current.name}: ${current.message}`
					: current.message,
			);
			current = current.cause;
		}
		return parts.join(": ");
	}
	const { code } = await captureBoatErrorFacts(error);
	return `HTTP ${String(error.response.status)}${code ? ` ${code}` : ""}`;
}

/** Innermost error code or name; messages can quote what Boat sent. */
function errorCode(error: unknown): string {
	let code = "unknown error";
	let current: unknown = error;
	for (let depth = 0; current instanceof Error && depth < 5; depth++) {
		code =
			"code" in current && typeof current.code === "string"
				? current.code
				: current.name;
		current = current.cause;
	}
	return code;
}

/**
 * Boat's explicit transient failure of a direct sandbox transfer
 * (HTTP 502 `sandbox_direct_failed` with `retryable: true`).
 */
export async function isRetryableDirectFailure(
	error: unknown,
): Promise<boolean> {
	if (!(error instanceof ResponseError) || error.response.status !== 502) {
		return false;
	}
	return (await captureBoatErrorFacts(error)).retryableDirect;
}

/**
 * Boat rejects launch env with more than 100 variables, over 64 KB, invalid
 * names or names it reserves; fail with a clear message before the call.
 */
export function validateBoatEnv(env: Record<string, string>): void {
	const entries = Object.entries(env);
	if (entries.length > MAX_ENV_VARS) {
		throw new Error(
			`Boat accepts at most ${String(MAX_ENV_VARS)} environment variables`,
		);
	}
	let bytes = 0;
	for (const [key, value] of entries) {
		if (!ENV_KEY.test(key) || key.length > 128) {
			throw new Error(`Invalid environment variable name: ${key}`);
		}
		if (RESERVED_ENV.test(key)) {
			throw new Error(`Environment variable name is reserved by Boat: ${key}`);
		}
		bytes += Buffer.byteLength(key) + Buffer.byteLength(value);
	}
	if (bytes > MAX_ENV_BYTES) {
		throw new Error("Boat accepts at most 64 KB of environment variables");
	}
}

/** Boat API client from explicit options or the BOAT_* environment. */
export function createBoatApi(
	options: Pick<BoatRuntimeOptions, "apiKey" | "basePath"> = {},
): BoatApi {
	const apiKey = options.apiKey ?? process.env.BOAT_API_KEY;
	if (!apiKey) {
		throw new Error(
			"SANDBOX_PROVIDER=boat requires BOAT_API_KEY to be set (get one from the Boat dashboard).",
		);
	}
	return new BoatApi(
		new Configuration({
			// Compose passes unset optional vars as empty strings; treat those as unset.
			basePath:
				options.basePath || process.env.BOAT_BASE_URL || DEFAULT_BASE_PATH,
			accessToken: apiKey,
			fetchApi: boatFetch,
		}),
	);
}

async function getBoatState(
	api: BoatApi,
	handle: string,
	assertAuthority?: () => void,
): Promise<BoatState> {
	// Records created by another provider (e.g. a Docker container id from
	// before switching to boat) aren't Boat sandboxes; provision afresh.
	if (!isBoatId(handle)) {
		return "missing";
	}
	try {
		const get = api.get;
		assertAuthority?.();
		const info = await Reflect.apply(get, api, [{ sandboxId: handle }]);
		assertAuthority?.();
		return info.sandbox.state;
	} catch (error) {
		if (isNotFound(error)) {
			return "missing";
		}
		throw error;
	}
}

/** Poll until the sandbox reaches one of `targets`; fails on a dead state. */
export async function waitForBoatState(
	api: BoatApi,
	handle: string,
	targets: ReadonlySet<string> = RUNNING_STATES,
	timeoutMs = DEFAULT_READY_TIMEOUT_MS,
	assertAuthority?: () => void,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const state = await getBoatState(api, handle, assertAuthority);
		if (targets.has(state)) {
			return;
		}
		if (DEAD_STATES.has(state)) {
			throw new SandboxProviderError(
				`Boat sandbox ${handle} entered state ${state}`,
			);
		}
		if (Date.now() > deadline) {
			throw new SandboxStartTimeoutError(
				`Timed out waiting for Boat sandbox ${handle} (state ${state})`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
	}
}

export class BoatRuntime implements SandboxRuntime {
	readonly name = "boat";
	// `launch` and `resumeArchived` send spec.ttlSeconds as Boat's absolute TTL.
	readonly enforcesLaunchTtl = true;
	// Both send spec.machineType as Boat's machine type too.
	readonly appliesLaunchMachineType = true;
	// `launch` refuses before a create, and Boat reports how an erase ended.
	readonly enforcesResumeOnly = true;
	readonly confirmsErasure = true;
	// Boat command cwd + file paths are relative to the sandbox work directory.
	readonly workdir = ".";
	// Boat runs commands as a non-root user, so /var/run isn't writable; keep
	// process bookkeeping under a user-writable tmp dir that isn't snapshotted.
	readonly procDir = "/tmp/ploy-proc";
	// Under the user's home (Boat's files API is limited to it), in a 0700 dir.
	readonly secretEnvFile = `${HOME_DIR}/${PRIVATE_DIR}/secret.env`;
	private readonly privateDirs = new Set<string>();
	private readonly api: BoatApi;
	private readonly logger: SandboxLogger;
	private readonly ttlSeconds: number | null;
	private readonly machineType?: CreateSandboxRequestTypeEnum;
	private readonly template?: string;
	private readonly templateSnapshotId?: string;
	private readonly org?: string;
	private readonly readyTimeoutMs: number;
	private readonly deletionRefusals?: BoatDeletionRefusals;

	constructor(options: BoatRuntimeOptions = {}) {
		this.deletionRefusals = options.deletionRefusals;
		this.logger = options.logger ?? defaultLogger;
		this.api = options.api ?? createBoatApi(options);
		const ttlFromEnv = process.env.BOAT_TTL_SECONDS
			? Number(process.env.BOAT_TTL_SECONDS)
			: DEFAULT_TTL_SECONDS;
		this.ttlSeconds =
			options.ttlSeconds !== undefined
				? options.ttlSeconds
				: ttlFromEnv > 0
					? ttlFromEnv
					: null;
		this.machineType =
			options.machineType ??
			((process.env.BOAT_MACHINE_TYPE || undefined) as
				| CreateSandboxRequestTypeEnum
				| undefined);
		this.template =
			options.template ?? (process.env.BOAT_TEMPLATE || undefined);
		this.templateSnapshotId =
			options.templateSnapshotId ??
			(process.env.BOAT_TEMPLATE_SNAPSHOT_ID || undefined);
		this.org = options.org ?? (process.env.BOAT_ORG || undefined);
		this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
	}

	async isAvailable(): Promise<boolean> {
		try {
			await this.api.limits();
			return true;
		} catch (error) {
			this.logger.warn("Boat provider not reachable", {
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
	}

	/**
	 * Boat's answer to `GET /limits` as a yes or no. No: no usable answer, an
	 * error (a wrong or blocked key too), no starts left in the hour or the day,
	 * or an account that Boat itself says cannot start. A full minute clears by
	 * itself and is a yes. Fields that are missing or odd are no reason for a no.
	 */
	async checkStart(signal: AbortSignal): Promise<RuntimeStartCheck> {
		const unreachable = (detail: string): RuntimeStartCheck => ({
			canStart: false,
			reason: "unreachable",
			detail,
		});
		// Boat may leave out fields that its client declares as always present.
		let limits: Partial<LimitsResponse> | null;
		try {
			limits = await this.api.limits({ org: this.org }, { signal });
		} catch (error) {
			return unreachable(
				error instanceof ResponseError
					? await describeBoatError(error)
					: `no usable answer (${errorCode(error)})`,
			);
		}
		if (!limits) {
			return unreachable("empty answer");
		}
		const isUsedUp = (window: "minute" | "hour" | "day") => {
			const remaining: unknown = limits.starts?.[window]?.remaining;
			return typeof remaining === "number" && remaining <= 0;
		};
		for (const window of ["day", "hour"] as const) {
			if (isUsedUp(window)) {
				return {
					canStart: false,
					reason: "start_limit",
					detail: `${window} start limit used up`,
				};
			}
		}
		if (limits.ok === false) {
			return unreachable("provider reports an error");
		}
		if (limits.canStart === false && !isUsedUp("minute")) {
			const reason: unknown = limits.startBlockedReason;
			return unreachable(
				typeof reason === "string" && /^\w{1,64}$/.test(reason)
					? `provider blocks starts (${reason})`
					: "provider blocks starts",
			);
		}
		return { canStart: true };
	}

	/**
	 * Two reads at once, neither of which starts or wakes the machine. One that
	 * fails or is ended by `signal` costs only its own fields. The SDK's typed
	 * answers drop these fields and its usage call has no `include`, so this adds
	 * the query and reads the raw bodies.
	 */
	async resourceRecord(
		handle: string,
		signal: AbortSignal,
	): Promise<SandboxResourceRecord> {
		if (!isBoatId(handle)) {
			return {};
		}
		const read = async (
			name: "usage" | "sandbox",
			request: () => Promise<{ raw: Response }>,
		): Promise<unknown> => {
			try {
				return await (await request()).raw.json();
			} catch (error) {
				this.logger.warn("Could not read Boat resource record", {
					read: name,
					error:
						error instanceof ResponseError
							? await describeBoatError(error)
							: `no usable answer (${errorCode(error)})`,
				});
				return undefined;
			}
		};
		const usageApi = this.api.withPreMiddleware(async ({ url, init }) => ({
			url: `${url}?include=peakMemoryBytes,oomKills`,
			init,
		}));
		const [usage, info] = await Promise.all([
			read("usage", () => usageApi.usageRaw({ sandboxId: handle }, { signal })),
			read("sandbox", () => this.api.getRaw({ sandboxId: handle }, { signal })),
		]);
		return toResourceRecord(usage, info);
	}

	async launch(spec: RuntimeLaunchSpec): Promise<string> {
		const freshInitialNoSnapshots = Object.hasOwn(
			spec,
			"freshInitialNoSnapshots",
		)
			? spec.freshInitialNoSnapshots
			: undefined;
		if (
			Object.hasOwn(spec, "freshInitialNoSnapshots") &&
			(freshInitialNoSnapshots !== true ||
				spec.controllerBootstrapOnly !== true)
		) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		const org = spec.privateNativeOrganizationId ?? this.org;
		if (
			Object.hasOwn(spec, "privateNativeOrganizationId") &&
			(!spec.controllerBootstrapOnly ||
				typeof spec.assertCreateAuthorized !== "function" ||
				typeof spec.reserveCreation !== "function" ||
				typeof spec.onAllocated !== "function" ||
				typeof spec.privateNativeOrganizationId !== "string" ||
				!spec.privateNativeOrganizationId.trim() ||
				spec.privateNativeOrganizationId !==
					spec.privateNativeOrganizationId.trim())
		) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		const assertAuthority = spec.assertCreateAuthorized;
		if (
			spec.controllerBootstrapOnly &&
			(!assertAuthority ||
				!org ||
				!spec.template?.trim() ||
				!spec.templateSnapshotId?.trim() ||
				!spec.machineType ||
				spec.absoluteExpiresAt === undefined ||
				(spec.previousHandle !== null && spec.previousHandle !== undefined) ||
				spec.creationPending ||
				Object.keys(spec.env).length !== 0 ||
				!spec.reserveCreation ||
				!spec.onAllocated)
		) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		assertAuthority?.();
		// Boat exposes neither OCI import nor a constrained root-supervisor profile:
		// no capability, no-new-privileges, pids or read-only-rootfs controls exist in
		// its create/command API, so every supervisor profile (minimal-supervisor,
		// task-supervisor) is refused. Validate before reuse as well: an old machine
		// cannot satisfy a new policy.
		if (spec.capabilityProfile && spec.capabilityProfile !== "isolated") {
			throw new Error(
				"Boat task-supervisor isolation is not verified or supported",
			);
		}
		if (spec.image?.includes("@")) {
			throw new Error(
				"Boat cannot execute an approved OCI image; use a separately approved native Boat setup recipe",
			);
		}
		const explicitTemplate =
			spec.template !== undefined || spec.templateSnapshotId !== undefined;
		if (
			explicitTemplate &&
			(!spec.template?.trim() || !spec.templateSnapshotId?.trim())
		) {
			throw new Error(
				"Boat per-launch recipes require both template and snapshot pin",
			);
		}
		const requestedTtl = spec.ttlSeconds ?? this.ttlSeconds;
		const ttlSeconds =
			spec.absoluteExpiresAt !== undefined
				? remainingLeaseTtlSeconds(
						spec.absoluteExpiresAt,
						Date.now(),
						requestedTtl ?? undefined,
					)
				: requestedTtl;

		if (explicitTemplate) {
			await this.verifyTemplate(
				spec.template,
				spec.templateSnapshotId,
				assertAuthority,
			);
		}
		validateBoatEnv(spec.env);
		const prev = spec.previousHandle;
		if (
			!spec.creationPending &&
			prev &&
			(await this.reusePrevious(prev, spec, ttlSeconds))
		) {
			if (explicitTemplate) {
				await this.verifyTemplate(
					spec.template,
					spec.templateSnapshotId,
					assertAuthority,
				);
			}
			return prev;
		}
		if (spec.resumeOnly) {
			throw new SandboxProviderError(
				"Boat has no disk left for this sandbox, and it must not be replaced by an empty one",
			);
		}
		if (prev && spec.absoluteExpiresAt !== undefined) {
			throw new PrivateProfileError("PROTECTION_UNAVAILABLE");
		}
		await this.verifyTemplate(
			spec.template,
			spec.templateSnapshotId,
			assertAuthority,
		);
		const request = {
			org,
			createSandboxRequest: {
				ttlSeconds: this.leaseTtl(spec, ttlSeconds, "create"),
				env: Object.fromEntries(
					Object.entries(spec.env).sort(([a], [b]) =>
						a < b ? -1 : a > b ? 1 : 0,
					),
				),
				noEnv: true,
				...(freshInitialNoSnapshots === true ? { snapshots: false } : {}),
				type: (spec.machineType ?? this.machineType) as
					| CreateSandboxRequestTypeEnum
					| undefined,
				from: spec.template ?? this.template,
			},
		};
		if (!spec.reserveCreation) {
			throw new Error("Boat create requires a persisted creation reservation");
		}
		const binding = {
			snapshotId: spec.templateSnapshotId ?? this.templateSnapshotId ?? null,
			profile: spec.capabilityProfile ?? null,
		};
		const requestHash = boatCreationRequestHash(request);
		const idempotencyKey = spec.controllerBootstrapOnly
			? await spec.reserveCreation(requestHash, binding, {
					provider: "boat",
					providerOrg: org!,
					template: spec.template!,
					snapshotId: spec.templateSnapshotId!,
					machineType: spec.machineType!,
					absoluteExpiresAt: spec.absoluteExpiresAt!,
					requestedAt: this.leaseRequests.get(spec.id)!.requestedAt,
					ttlSeconds: request.createSandboxRequest.ttlSeconds!,
				})
			: await spec.reserveCreation(requestHash, binding);
		if (
			typeof idempotencyKey !== "string" ||
			!/^[\x21-\x7e]{1,255}$/.test(idempotencyKey)
		) {
			throw new Error(
				"Boat creation reservation returned an invalid idempotency key",
			);
		}
		const creationName =
			spec.controllerBootstrapOnly ||
			spec.absoluteExpiresAt !== undefined ||
			spec.creationUnnamed
				? undefined
				: sandboxName(spec.id);
		const createOnce = () => {
			if (spec.absoluteExpiresAt !== undefined) {
				const ttl = request.createSandboxRequest.ttlSeconds;
				if (
					typeof ttl !== "number" ||
					remainingLeaseTtlSeconds(spec.absoluteExpiresAt, Date.now()) < ttl
				) {
					throw new PrivateProfileError("PRIVATE_PROFILE_OPERATION_UNCERTAIN");
				}
				this.leaseRequests.set(spec.id, {
					operation: "create",
					requestedAt: Date.now(),
					expiresAt: spec.absoluteExpiresAt,
					ttlSeconds: ttl,
				});
			}
			const create = this.api.create;
			assertAuthority?.();
			return Reflect.apply(create, this.api, [
				{ ...request, idempotencyKey },
				...(creationName ? [withSandboxName(creationName)] : []),
			]);
		};
		// Repeating an unanswered create while Boat still works on it is refused
		// until the machine exists.
		const answerBy = Date.now() + PROVISION_TIMEOUT_MS;
		let created: Awaited<ReturnType<BoatApi["create"]>> | undefined;
		while (!created) {
			try {
				created = await this.call("create", createOnce);
			} catch (error) {
				if (
					!spec.creationPending ||
					Date.now() >= answerBy ||
					!(await isCreationInProgress(error))
				) {
					throw error;
				}
				await delay(CREATION_POLL_INTERVAL_MS);
			}
		}
		const sandboxId = created.sandbox.id;
		// Custody receipt persistence is independent from permission to continue IO.
		await spec.onAllocated?.(sandboxId);
		assertAuthority?.();
		try {
			await this.waitFor(sandboxId, RUNNING_STATES, assertAuthority);
			if (explicitTemplate) {
				await this.verifyTemplate(
					spec.template,
					spec.templateSnapshotId,
					assertAuthority,
				);
			}
		} catch (error) {
			// A persisted allocation remains recoverable even if readiness is uncertain.
			if (!spec.onAllocated) {
				await this.destroy(sandboxId, spec.volumeName, spec.id).catch(
					() => undefined,
				);
			}
			throw error;
		}
		assertAuthority?.();
		if (spec.controllerBootstrapOnly) {
			return sandboxId;
		}
		// Mark it as Ploy's so the retention sweeper can find orphans. Optional:
		// a key without sandbox.update just skips this.
		await this.api
			.update({
				sandboxId,
				updateSandboxRequest: { name: sandboxName(spec.id) },
			})
			.catch(async (error: unknown) => {
				this.logger.warn("Could not name Boat sandbox", {
					sandboxId,
					error: await describeBoatError(error),
				});
			});
		this.logger.info("Boat sandbox launched", {
			sandboxId,
			id: spec.id,
			template: spec.template ?? this.template,
			machineType: created.sandbox.type,
		});
		return sandboxId;
	}

	async state(handle: string): Promise<SandboxRuntimeState> {
		const state = await this.boatState(handle);
		if (RUNNING_STATES.has(state)) {
			return "running";
		}
		if (DEAD_STATES.has(state)) {
			return "missing";
		}
		// Starting/archiving/archived → (re)launch, which resumes or waits it out.
		return "exited";
	}

	private boatState(handle: string): Promise<BoatState> {
		return getBoatState(this.api, handle);
	}

	private waitFor(
		handle: string,
		targets: ReadonlySet<string>,
		assertAuthority?: () => void,
	): Promise<void> {
		return waitForBoatState(
			this.api,
			handle,
			targets,
			this.readyTimeoutMs,
			assertAuthority,
		);
	}

	async startedAt(handle: string): Promise<Date | null> {
		try {
			const info = await this.api.get({ sandboxId: handle });
			return info.sandbox.updatedAt ?? info.sandbox.createdAt ?? null;
		} catch {
			return null;
		}
	}

	async exec(
		handle: string,
		command: string,
		options?: RuntimeExecOptions,
	): Promise<RuntimeExecResult> {
		if (options?.onOutput) {
			return await this.execStreaming(
				handle,
				command,
				options.onOutput,
				options,
			);
		}
		const res = await this.command(handle, command, options);
		return {
			stdout: res.stdout,
			stderr: res.stderr,
			exitCode: res.timedOut ? 124 : (res.exitCode ?? (res.success ? 0 : 1)),
			truncated: Boolean(res.stdoutTruncated || res.stderrTruncated),
		};
	}

	/** Run to completion over Boat's command stream, forwarding output live. */
	private async execStreaming(
		handle: string,
		command: string,
		onOutput: (chunk: string) => void,
		options: RuntimeExecOptions,
	): Promise<RuntimeExecResult> {
		const stdout = new SandboxOutputBuffer();
		const stderr = new SandboxOutputBuffer();
		const timeoutSeconds = commandTimeoutSeconds(options.timeoutMs);
		for await (const frame of streamCommand(
			this.api,
			handle,
			await this.prepare(handle, command, options),
			{ timeoutSeconds, signal: commandDeadline(timeoutSeconds) },
		)) {
			if (frame.type === "stdout" && frame.data) {
				const accepted = stdout.append(frame.data);
				if (accepted) {
					onOutput(accepted);
				}
			} else if (frame.type === "stderr" && frame.data) {
				const accepted = stderr.append(frame.data);
				if (accepted) {
					onOutput(accepted);
				}
			} else if (frame.type === "exit") {
				return {
					stdout: stdout.toString(),
					stderr: stderr.toString(),
					truncated: stdout.truncated || stderr.truncated,
					exitCode: frame.timedOut
						? 124
						: (frame.exitCode ?? (frame.success ? 0 : 1)),
				};
			} else if (frame.type === "error") {
				throw new Error(
					`boat command failed: ${frame.message ?? frame.error ?? "unknown error"}`,
				);
			}
		}
		throw new Error("boat command stream ended without an exit frame");
	}

	execStream(
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env" | "timeoutMs">,
	): RuntimeExecStream {
		return new BoatExecStream(
			this.api,
			handle,
			() => this.prepare(handle, command, options),
			commandTimeoutSeconds(options?.timeoutMs),
		);
	}

	async execDetached(
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env">,
	): Promise<void> {
		const prepared = await this.prepare(handle, command, options);
		// A detached start returns immediately; bound it like a control call.
		await this.call("command", () =>
			this.api.command(
				{
					sandboxId: handle,
					commandRequest: { command: prepared, detached: true },
				},
				{ signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) },
			),
		);
	}

	async writeFile(
		handle: string,
		path: string,
		content: string,
	): Promise<void> {
		try {
			// Boat retains command text: payloads must travel only through the files API.
			if (path.startsWith(`${HOME_DIR}/${PRIVATE_DIR}/`)) {
				await this.ensurePrivateDir(handle);
			}
			if (!path.startsWith("/") || path.startsWith(`${HOME_DIR}/`)) {
				await this.writeApiFile(handle, path, content);
				return;
			}
			await this.ensurePrivateDir(handle);
			const staged = `${HOME_DIR}/${PRIVATE_DIR}/env/${randomUUID()}.file`;
			await this.writeApiFile(handle, staged, content);
			const slash = path.lastIndexOf("/");
			const dir = slash > 0 ? path.slice(0, slash) : "";
			const mkdir = dir ? `mkdir -p -- ${shellQuote(dir)} && ` : "";
			const cleanup = shellQuote(`rm -f -- ${shellQuote(staged)}`);
			const script = `trap ${cleanup} EXIT; ${mkdir}cat -- ${shellQuote(staged)} > ${shellQuote(path)}`;
			const res = await this.command(handle, script, { timeoutMs: 30_000 });
			if (!res.success) {
				throw new BoatFileWriteError();
			}
		} catch (error) {
			// A provider error, command stderr or cause may echo the private payload.
			throw error instanceof BoatFileWriteError
				? error
				: new BoatFileWriteError();
		}
	}

	async stop(handle: string): Promise<void> {
		if (!isBoatId(handle)) {
			return;
		}
		const initialState = await this.boatState(handle);
		if (initialState === "archived") {
			return;
		}
		if (initialState === "archiving") {
			await this.waitFor(handle, new Set(["archived"]));
			return;
		}
		if (DEAD_STATES.has(initialState)) {
			throw new Error(
				`Cannot stop Boat sandbox ${handle} (state=${initialState})`,
			);
		}
		try {
			await this.api.stop({ sandboxId: handle });
		} catch (error) {
			if (!(error instanceof ResponseError) || error.response.status !== 400) {
				throw error;
			}
			if ((await captureBoatErrorFacts(error)).code !== "stop_failed") {
				throw error;
			}
			// A provider TTL can archive the sandbox between our read and stop.
			const state = await this.boatState(handle);
			if (state === "archived") {
				return;
			}
			if (state === "archiving") {
				await this.waitFor(handle, new Set(["archived"]));
				return;
			}
			throw error;
		}
		// Boat keeps reporting the sandbox as ready for a moment after accepting the
		// stop; wait for it to leave that state so the next launch() resumes it
		// instead of reusing a machine that is about to be archived.
		const deadline = Date.now() + STOP_SETTLE_TIMEOUT_MS;
		while (true) {
			const state = await this.boatState(handle);
			if (state === "archiving" || state === "archived") {
				return;
			}
			if (!RUNNING_STATES.has(state)) {
				throw new Error(
					`Boat sandbox ${handle} failed to stop (state=${state})`,
				);
			}
			if (Date.now() >= deadline) {
				throw new Error(
					`Timed out stopping Boat sandbox ${handle} (state=${state})`,
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}

	async download(
		handle: string,
		path: string,
		signal?: AbortSignal,
		maxBytes = DEFAULT_TRANSFER_BYTES,
	): Promise<ReadableStream<Uint8Array>> {
		if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
			throw new Error("Invalid artifact transfer limit");
		}
		const transferSignal = signal ?? AbortSignal.timeout(SANDBOX_MAX_EXEC_MS);
		const download = async (file: string, requestSignal: AbortSignal) => {
			// Reading a finished artifact (or a staged chunk) is idempotent, so a
			// transient direct-transfer failure before the body starts is retried.
			let response: Awaited<ReturnType<BoatApi["artifactRaw"]>>;
			for (let attempt = 0; ; attempt++) {
				try {
					response = await this.api.artifactRaw(
						{ sandboxId: handle, path: file },
						{ signal: requestSignal },
					);
					break;
				} catch (error) {
					if (attempt >= 2 || !(await isRetryableDirectFailure(error))) {
						throw error;
					}
					await delay(500 * 2 ** attempt, undefined, { signal: requestSignal });
				}
			}
			if (!response.raw.body) {
				throw new Error("Missing artifact body");
			}
			return boundArtifactStream(response.raw.body, maxBytes);
		};
		return await this.call("artifact", async () => {
			try {
				return await download(path, transferSignal);
			} catch (error) {
				if (
					!(error instanceof ResponseError) ||
					error.response.status !== 400
				) {
					throw error;
				}
				if (!(await captureBoatErrorFacts(error)).artifactTooLarge) {
					throw error;
				}
			}
			return await downloadChunkedArtifact({
				path,
				maxBytes,
				signal: transferSignal,
				download: (file, requestSignal) =>
					this.call("artifact", () => download(file, requestSignal)),
				command: (script, requestSignal) =>
					this.call("artifact staging", async () => {
						const result = await this.api.command(
							{
								sandboxId: handle,
								commandRequest: { command: script, timeoutSeconds: 30 },
							},
							{
								signal: AbortSignal.any([
									...(requestSignal ? [requestSignal] : []),
									AbortSignal.timeout(CONTROL_TIMEOUT_MS),
								]),
							},
						);
						if (!("stdout" in result) || !result.success) {
							throw new Error("Artifact staging command failed");
						}
						return result.stdout;
					}),
			});
		});
	}

	async destroy(
		handle: string | null,
		_volumeName: string,
		recordId: string,
		options?: { confirmErasure?: boolean },
	): Promise<"refused" | "erased" | undefined> {
		if (!handle || !isBoatId(handle)) {
			return;
		}
		const confirmBy = Date.now() + CONFIRM_ERASURE_TIMEOUT_MS;
		// Permanent deletion: the machine, its snapshots and content are erased in
		// the background. Unlike stop(), nothing is retained for a later resume.
		let operationId: string;
		try {
			const accepted = await this.api.deleteSandbox({
				sandboxId: handle,
				xAsciiConfirmDelete: handle,
			});
			operationId = accepted.operation.id;
		} catch (error) {
			if (isNotFound(error)) {
				await this.settleRefusal(handle, "not_found");
				return;
			}
			// A scoped key with sandbox.delete-own cannot delete sandboxes that an
			// earlier key created. Archive it instead and let the caller replace it.
			// The recorded refusal is tried again (see deletion-refusals.ts).
			if (await isDeletionRefused(error)) {
				await this.stop(handle).catch(() => {
					throw error;
				});
				this.privateDirs.delete(handle);
				this.logger.warn(
					"Boat sandbox could not be deleted with this API key; left archived for an account owner to delete",
					{ sandboxId: handle },
				);
				await this.recordRefusal(handle, recordId);
				return "refused";
			}
			throw new Error(`boat delete failed: ${await describeBoatError(error)}`, {
				cause: error,
			});
		}
		this.privateDirs.delete(handle);
		await this.settleRefusal(handle, "accepted");
		// Follow the erase briefly so failures show up in logs. Data can legitimately
		// outlive this (e.g. waiting for upload links to expire), so don't block on it.
		if (options?.confirmErasure) {
			return await this.confirmErasure(handle, operationId, confirmBy);
		}
		const deadline = Date.now() + DELETE_SETTLE_TIMEOUT_MS;
		for (;;) {
			const { operation } = await this.api
				.getDeletionOperation({ operationId })
				.catch(() => ({ operation: undefined }));
			if (!operation || operation.status === "completed") {
				return;
			}
			if (Date.now() > deadline) {
				this.logger.info("Boat sandbox deletion still in progress", {
					sandboxId: handle,
					status: operation.status,
					stage: operation.stage,
				});
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, 2000));
		}
	}

	/**
	 * "erased" only if Boat reports this erase, of this machine, as completed and
	 * the answer arrives before `deadline`. A failed read says nothing and is
	 * asked again. No read starts at or after the deadline, and none outlasts it.
	 */
	private async confirmErasure(
		handle: string,
		operationId: string,
		deadline: number,
	): Promise<"erased" | undefined> {
		const remaining = () => deadline - Date.now();
		while (remaining() > 0) {
			const operation = await this.readDeletion(operationId, remaining());
			if (remaining() <= 0) {
				break;
			}
			if (operation?.status === "completed") {
				return operation.id === operationId && operation.targetId === handle
					? "erased"
					: undefined;
			}
			const pauseMs = Math.min(2000, remaining());
			await new Promise((resolve) => setTimeout(resolve, pauseMs));
		}
		this.logger.info("Boat sandbox erase not confirmed in time", {
			sandboxId: handle,
		});
		return undefined;
	}

	/** Undefined if the read fails or takes `timeoutMs` or longer. */
	private async readDeletion(operationId: string, timeoutMs: number) {
		const controller = new AbortController();
		let timer: NodeJS.Timeout | undefined;
		try {
			const { operation } = await Promise.race([
				this.api.getDeletionOperation(
					{ operationId },
					{ signal: controller.signal },
				),
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(new Error("No answer in time"));
						controller.abort();
					}, timeoutMs);
				}),
			]);
			return operation;
		} catch {
			return undefined;
		} finally {
			clearTimeout(timer);
		}
	}

	/** Just the delete request: no stop, no waiting and nothing recorded. */
	async requestDeletion(
		handle: string,
	): Promise<"accepted" | "not_found" | "refused"> {
		try {
			await this.api.deleteSandbox({
				sandboxId: handle,
				xAsciiConfirmDelete: handle,
			});
			return "accepted";
		} catch (error) {
			if (isNotFound(error)) {
				return "not_found";
			}
			if (await isDeletionRefused(error)) {
				return "refused";
			}
			throw new Error(`boat delete failed: ${await describeBoatError(error)}`, {
				cause: error,
			});
		}
	}

	async deletionRefusedSince(recordId: string): Promise<Date | undefined> {
		return await this.deletionRefusals?.openSince(recordId);
	}

	/** A refusal nobody knows of would look like a deletion, so failing is right. */
	private async recordRefusal(handle: string, recordId: string): Promise<void> {
		try {
			if (!this.deletionRefusals) {
				throw new Error("No store for refused deletions");
			}
			await this.deletionRefusals.record(handle, recordId);
		} catch (error) {
			this.logger.warn("Could not record a refused Boat sandbox deletion", {
				sandboxId: handle,
				error: errorCode(error),
			});
			throw new Error("The refused deletion could not be recorded");
		}
	}

	/** Best effort: the deletion went through, and the retry job settles it too. */
	private async settleRefusal(
		handle: string,
		resolution: "accepted" | "not_found",
	): Promise<void> {
		try {
			await this.deletionRefusals?.resolve(handle, resolution);
		} catch (error) {
			this.logger.warn("Could not settle a refused Boat sandbox deletion", {
				sandboxId: handle,
				error: errorCode(error),
			});
		}
	}

	/**
	 * Read a file through Boat's files API (paths under the user's home only);
	 * returns undefined for other paths so the caller falls back to `cat`.
	 */
	async readFile(handle: string, path: string): Promise<string | undefined> {
		if (path.startsWith("/") && !path.startsWith(`${HOME_DIR}/`)) {
			return undefined;
		}
		const res = await this.call("readFile", () =>
			this.api.readFile({ sandboxId: handle, path, encoding: "base64" }),
		);
		return Buffer.from(res.content, "base64").toString("utf8");
	}

	/**
	 * Verify startup configuration: HTTPS endpoints (credentials travel over
	 * them), the key's scope, and the template pin. Throws on a misconfiguration
	 * that must not run; warns on an unrestricted key unless
	 * BOAT_REQUIRE_SCOPED_KEY=true.
	 */
	async checkConfiguration(aiUrl: string | undefined): Promise<void> {
		const basePath = process.env.BOAT_BASE_URL || DEFAULT_BASE_PATH;
		if (!basePath.startsWith("https://")) {
			throw new Error("BOAT_BASE_URL must use https://");
		}
		if (!aiUrl) {
			this.logger.warn(
				"SANDBOX_AI_URL is not set; sandboxes of projects with `ai: true` get no AI gateway access",
			);
		} else if (!aiUrl.startsWith("https://") || isPrivateUrl(aiUrl)) {
			throw new Error(
				"SANDBOX_AI_URL must be a public https:// URL for the boat provider (Boat machines can't reach internal hosts)",
			);
		}
		const keys = await this.call("apiKeys", () => this.api.apiKeys());
		// Only an unrestricted (admin/legacy) key can list the account's keys.
		if (keys.apiKeys.length > 0) {
			if (process.env.BOAT_REQUIRE_SCOPED_KEY === "true") {
				throw new Error(
					"BOAT_API_KEY is an unrestricted key; use a scoped key (BOAT_REQUIRE_SCOPED_KEY=true)",
				);
			}
			this.logger.warn(
				"BOAT_API_KEY is an unrestricted Boat key; use a scoped, expiring key with only the sandbox actions Ploy needs",
			);
		}
		await this.verifyTemplate();
	}

	/** Refuse to launch from a template that no longer matches its pin. */
	private async verifyTemplate(
		name = this.template,
		pin = this.templateSnapshotId,
		assertAuthority?: () => void,
	): Promise<void> {
		if (!name || !pin) {
			return;
		}
		const template = name;
		const { snapshot } = await this.call("getNamedSnapshot", () => {
			const get = this.api.getNamedSnapshot;
			assertAuthority?.();
			return Reflect.apply(get, this.api, [{ name: template }]);
		});
		assertAuthority?.();
		if (snapshot.status !== "ready" || snapshot.snapshotId !== pin) {
			throw new Error(
				`Boat template ${template} changed (snapshot ${snapshot.snapshotId ?? "none"}, expected ${pin}); refusing to launch`,
			);
		}
	}

	/** Delete the machines an unanswered create for this record produced. */
	public async abandonCreation(recordId: string, since: Date): Promise<void> {
		const name = sandboxName(recordId);
		const oldest = since.getTime() - CLOCK_SKEW_MS;
		let cursor: string | null | undefined;
		do {
			const page = await this.call("sandboxes", () =>
				this.api.sandboxes({ org: this.org, limit: 100, sort: "desc", cursor }),
			);
			const recent = page.sandboxes.filter(
				({ createdAt }) => !createdAt || createdAt.getTime() >= oldest,
			);
			for (const sandbox of recent) {
				if (sandbox.name === name) {
					await this.destroy(sandbox.id, "", recordId);
				}
			}
			cursor =
				recent.length === page.sandboxes.length
					? page.pageInfo?.nextCursor
					: null;
		} while (cursor);
	}

	/** Boat sandboxes this control plane created, with their record ids. */
	async listPloySandboxes(): Promise<
		{ sandboxId: string; recordId: string; createdAt: Date }[]
	> {
		const found: { sandboxId: string; recordId: string; createdAt: Date }[] =
			[];
		let cursor: string | null | undefined;
		do {
			const page = await this.call("sandboxes", () =>
				this.api.sandboxes({ org: this.org, limit: 100, cursor }),
			);
			for (const sandbox of page.sandboxes) {
				if (sandbox.name.startsWith(SANDBOX_NAME_PREFIX)) {
					found.push({
						sandboxId: sandbox.id,
						recordId: sandbox.name.slice(SANDBOX_NAME_PREFIX.length),
						createdAt: sandbox.createdAt ?? new Date(),
					});
				}
			}
			cursor = page.pageInfo?.nextCursor;
		} while (cursor);
		return found;
	}

	private async writeApiFile(
		handle: string,
		path: string,
		content: string,
	): Promise<void> {
		const signal = AbortSignal.timeout(CONTROL_TIMEOUT_MS);
		try {
			await this.call("writeFile", async () => {
				for (let attempt = 0; ; attempt++) {
					try {
						const acknowledgement = await this.api.writeFile(
							{
								sandboxId: handle,
								fileWriteRequest: { path, content, encoding: "utf8" },
							},
							{ signal },
						);
						if (!isBoatFileWriteAck(acknowledgement, path, "utf8", content)) {
							throw new BoatFileWriteError();
						}
						return;
					} catch (error) {
						if (attempt >= 2 || !(await isRetryableDirectFailure(error))) {
							throw error;
						}
						// PUT replaces identical bytes; commands are never retried.
						await delay(250 * 2 ** attempt, undefined, { signal });
					}
				}
			});
		} catch (error) {
			// Also protects env staging, whose caller does not go through writeFile.
			throw error instanceof BoatFileWriteError
				? error
				: new BoatFileWriteError();
		}
	}

	/**
	 * Classify a start rejected by Boat's plan start limits. Only an hour or a day
	 * that shows nothing left is `start_limit`, because callers give up on it.
	 * Everything else is retried like capacity: a full minute, which may have
	 * passed by the time Boat is asked, and numbers that Boat does not give.
	 */
	private async startLimitFailure(): Promise<{
		code: "capacity" | "start_limit";
		startLimit?: { window: string; limit: number; used: number };
	}> {
		const limits = (await this.api
			.limits({ org: this.org })
			.catch(() => null)) as {
			starts?: Record<
				string,
				{ limit?: number; used?: number; remaining?: number } | undefined
			>;
		} | null;
		const starts = limits?.starts;
		for (const window of ["day", "hour"]) {
			const usage = starts?.[window];
			if (typeof usage?.remaining === "number" && usage.remaining <= 0) {
				return {
					code: "start_limit",
					startLimit: {
						window,
						limit: usage.limit ?? 0,
						used: usage.used ?? 0,
					},
				};
			}
		}
		return { code: "capacity" };
	}

	/** Run a Boat API call, turning failures into errors with status and code. */
	private async call<T>(operation: string, fn: () => Promise<T>): Promise<T> {
		try {
			return await fn();
		} catch (error) {
			if (operation === "writeFile") {
				// Preserve only this fixed, explicitly retryable provider enum; never raw text or cause.
				throw new BoatFileWriteError(await isRetryableDirectFailure(error));
			}
			const message = await describeBoatError(error);
			if (operation === "resume" && isTimeout(error)) {
				throw new SandboxStartTimeoutError(
					`boat resume failed: no answer within ${String(PROVISION_TIMEOUT_MS / 1000)}s`,
					{ cause: error },
				);
			}
			// Only a status and code are safe to log; a network or parse error can
			// quote what Boat sent.
			const Failure = !(error instanceof ResponseError)
				? Error
				: operation === "create" && isRefusal(error, message)
					? SandboxCreationRefusedError
					: SandboxProviderError;
			const failure = new Failure(`boat ${operation} failed: ${message}`, {
				cause: error,
			});
			if (
				(operation === "create" || operation === "resume") &&
				error instanceof ResponseError &&
				error.response.status === 429 &&
				/rate_limited/.test(message)
			) {
				Object.assign(failure, await this.startLimitFailure());
			} else if (
				(operation === "create" || operation === "resume") &&
				error instanceof ResponseError &&
				[429, 503].includes(error.response.status) &&
				/limit_reached|no_ready_machine/.test(message)
			) {
				Object.assign(failure, { code: "capacity" });
			}
			throw failure;
		}
	}

	/**
	 * Compose the command for Boat. Per-command env goes into a private env file
	 * (written through the files API, never the command text) that the command
	 * sources and removes before running.
	 */
	private async prepare(
		handle: string,
		command: string,
		options?: Pick<RuntimeExecOptions, "cwd" | "env">,
	): Promise<string> {
		const entries = Object.entries(options?.env ?? {});
		if (entries.length === 0) {
			return buildShellCommand(command, options?.cwd);
		}
		for (const [key] of entries) {
			if (!ENV_KEY.test(key)) {
				throw new Error(`Invalid environment variable name: ${key}`);
			}
		}
		await this.ensurePrivateDir(handle);
		const file = `${HOME_DIR}/${PRIVATE_DIR}/env/${randomUUID()}.env`;
		await this.writeApiFile(
			handle,
			file,
			`${entries.map(([key, value]) => `${key}=${shellQuote(value)}`).join("\n")}\n`,
		);
		return buildShellCommand(command, options?.cwd, file);
	}

	/** Create the 0700 dir that holds env files, once per sandbox. */
	private async ensurePrivateDir(handle: string): Promise<void> {
		if (this.privateDirs.has(handle)) {
			return;
		}
		const res = await this.command(
			handle,
			`mkdir -p ${PRIVATE_DIR}/env && chmod 700 ${PRIVATE_DIR} ${PRIVATE_DIR}/env`,
		);
		if (!res.success) {
			throw new Error(`boat: could not create ${PRIVATE_DIR}: ${res.stderr}`);
		}
		this.privateDirs.add(handle);
	}

	private async command(
		handle: string,
		command: string,
		options?: RuntimeExecOptions,
	): Promise<CommandResponse> {
		const prepared = await this.prepare(handle, command, options);
		const timeoutSeconds = commandTimeoutSeconds(options?.timeoutMs);
		const res = await this.call("command", () =>
			this.api.command(
				{
					sandboxId: handle,
					commandRequest: { command: prepared, timeoutSeconds },
				},
				{ signal: commandDeadline(timeoutSeconds) },
			),
		);
		if (!("stdout" in res)) {
			throw new Error("boat command returned a detached response");
		}
		return res;
	}

	/**
	 * Bring back the sandbox's previous Boat instance. False means it is gone
	 * for good (deleted, or stopped with its snapshots expired), so the caller
	 * provisions a fresh one, or fails if the sandbox may only go on.
	 */
	private async reusePrevious(
		prev: string,
		spec: RuntimeLaunchSpec,
		ttlSeconds: number | null | undefined,
	): Promise<boolean> {
		const state = await this.boatState(prev);
		if (RUNNING_STATES.has(state)) {
			return true;
		}
		if (state === "archiving" || state === "archived") {
			// Resuming mid-archive cancels the stop and keeps the old machine with
			// its original env, so let the archive finish first. Resuming from
			// archived re-injects env.
			if (state === "archiving") {
				await this.waitFor(prev, new Set(["archived"]));
			}
			return await this.resumeArchived(prev, spec, ttlSeconds);
		}
		if (!DEAD_STATES.has(state)) {
			// Starting, or a state this runtime doesn't know: never replace a
			// sandbox that may still hold the filesystem, wait for it instead.
			await this.waitFor(prev, RUNNING_STATES);
			return true;
		}
		if (state !== "missing" && state !== "cancelled") {
			throw new Error(
				`Boat sandbox ${prev} is in state ${state}; preserving its disk and snapshots for recovery or explicit destruction`,
			);
		}
		return false;
	}

	/**
	 * Resume an archived sandbox. False when Boat no longer has a snapshot to
	 * resume from: it deletes a stopped sandbox's automatic snapshots after its
	 * retention period, and that can happen between the check and the resume.
	 */
	private async resumeArchived(
		handle: string,
		spec: RuntimeLaunchSpec,
		ttlSeconds: number | null | undefined,
	): Promise<boolean> {
		const archived = await this.resumable(handle);
		if (!archived) {
			return false;
		}
		// A size this Ploy does not know cannot be compared; it is kept as well.
		if (
			spec.resumeOnly &&
			spec.machineType &&
			isSandboxMachineType(archived.type) &&
			archived.type !== spec.machineType
		) {
			throw new SandboxProviderError(
				`Boat sandbox ${handle} goes on only in its own size ${archived.type}, not in ${spec.machineType}`,
			);
		}
		const resume = async (type?: string) => {
			try {
				const result = await this.call("resume", () =>
					this.api.resume({
						sandboxId: handle,
						resumeRequest: {
							env: spec.env,
							noEnv: true,
							ttlSeconds: this.leaseTtl(spec, ttlSeconds, "resume"),
							type: type as ResumeRequestTypeEnum | undefined,
						},
					}),
				);
				recordPlatformOperation("sandbox_restore_attempt", "success");
				return result;
			} catch (error) {
				recordPlatformOperation("sandbox_restore_attempt", "failure");
				throw error;
			}
		};
		try {
			let resumed: Awaited<ReturnType<typeof resume>>;
			try {
				// Without a size Boat keeps the one the sandbox has.
				resumed = await resume(spec.resumeOnly ? undefined : spec.machineType);
			} catch (error) {
				// Boat refuses to shrink a sandbox whose data won't fit the smaller
				// disk; keep its current size rather than losing the filesystem. Never
				// when the caller asked for the size: another one is not its choice.
				if (
					spec.requireMachineType ||
					spec.image?.startsWith("boat-template:") ||
					!spec.machineType ||
					!(error instanceof Error) ||
					!/type_too_small/.test(error.message)
				) {
					throw error;
				}
				this.logger.warn("Boat sandbox too large to shrink; keeping its size", {
					sandboxId: handle,
					machineType: spec.machineType,
				});
				resumed = await resume();
			}
			await this.waitFor(handle, RUNNING_STATES);
			this.logger.info("Boat sandbox resumed", {
				sandboxId: handle,
				id: spec.id,
				machineType: resumed.sandbox?.type,
			});
			return true;
		} catch (error) {
			if (
				spec.image?.startsWith("boat-template:") ||
				(await this.resumable(handle).catch(() => true))
			) {
				throw error;
			}
			return false;
		}
	}

	/** The sandbox, if Boat still holds a snapshot of it to resume from. */
	private async resumable(handle: string): Promise<Sandbox | null> {
		let sandbox: Sandbox;
		try {
			({ sandbox } = await this.api.get({ sandboxId: handle }));
		} catch (error) {
			if (isNotFound(error)) {
				this.logger.warn("Boat sandbox is gone", {
					sandboxId: handle,
				});
				return null;
			}
			throw error;
		}
		if (!sandbox.snapshotAvailable) {
			this.logger.warn(
				"Boat sandbox has no snapshot to resume (expired or deleted)",
				{ sandboxId: handle, state: sandbox.state },
			);
			return null;
		}
		return sandbox;
	}

	private readonly leaseRequests = new Map<
		string,
		{
			operation: "create" | "resume";
			requestedAt: number;
			expiresAt: number;
			ttlSeconds: number;
		}
	>();

	public absoluteLeaseReceipt(recordId: string) {
		const receipt = this.leaseRequests.get(recordId);
		return receipt ? { ...receipt } : undefined;
	}

	private leaseTtl(
		spec: RuntimeLaunchSpec,
		requested: number | null | undefined,
		operation: "create" | "resume",
	): number | null | undefined {
		if (spec.absoluteExpiresAt === undefined) {
			return requested;
		}
		const requestedAt = Date.now();
		const ttlSeconds = remainingLeaseTtlSeconds(
			spec.absoluteExpiresAt,
			requestedAt,
			requested ?? undefined,
		);
		this.leaseRequests.set(spec.id, {
			operation,
			requestedAt,
			expiresAt: spec.absoluteExpiresAt,
			ttlSeconds,
		});
		return ttlSeconds;
	}

	public async inspectState(
		handle: string,
	): Promise<
		| "running"
		| "stopped"
		| "transitioning"
		| "missing"
		| "destroyed"
		| "unknown"
	> {
		if (!isBoatId(handle)) {
			return "unknown";
		}
		try {
			const info = await this.api.get({ sandboxId: handle });
			switch (info?.sandbox?.state) {
				case "running":
				case "ready":
				case "idle":
					return "running";
				case "archived":
					return "stopped";
				case "init":
				case "provisioning":
				case "provisioned":
				case "cloning":
				case "archiving":
					return "transitioning";
				case "cancelled":
					return "destroyed";
				default:
					return "unknown";
			}
		} catch (error) {
			return isNotFound(error) ? "missing" : "unknown";
		}
	}

	public async destroyTracked(
		handle: string,
		previous: RuntimeDeletionReceipt | undefined,
		persist: (receipt: RuntimeDeletionReceipt) => Promise<void>,
	): Promise<RuntimeDeletionReceipt> {
		if (!isBoatId(handle)) {
			throw new PrivateProfileError("REVOCATION_INCOMPLETE");
		}
		let receipt: RuntimeDeletionReceipt;
		if (previous) {
			if (
				previous.provider !== this.name ||
				previous.handle !== handle ||
				typeof previous.operationId !== "string" ||
				previous.operationId.length < 1 ||
				previous.operationId.length > 255 ||
				Array.from(previous.operationId).some(
					(c) => c.charCodeAt(0) < 33 || c.charCodeAt(0) > 126,
				) ||
				!Number.isSafeInteger(previous.acceptedAt) ||
				previous.acceptedAt <= 0 ||
				!["pending", "completed"].includes(previous.status)
			) {
				throw new PrivateProfileError("REVOCATION_INCOMPLETE");
			}
			receipt = { ...previous };
			if (receipt.status === "completed") {
				if (
					!Number.isSafeInteger(receipt.completedAt) ||
					!receipt.completedAt ||
					receipt.completedAt <= 0
				) {
					throw new PrivateProfileError("REVOCATION_INCOMPLETE");
				}
				return receipt;
			}
		} else {
			let operationId: string;
			try {
				const accepted = await this.api.deleteSandbox(
					{ sandboxId: handle, xAsciiConfirmDelete: handle },
					{ signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) },
				);
				operationId = accepted.operation.id;
			} catch {
				throw new PrivateProfileError("REVOCATION_INCOMPLETE");
			}
			if (
				typeof operationId !== "string" ||
				operationId.length < 1 ||
				operationId.length > 255 ||
				Array.from(operationId).some(
					(c) => c.charCodeAt(0) < 33 || c.charCodeAt(0) > 126,
				)
			) {
				throw new PrivateProfileError("REVOCATION_INCOMPLETE");
			}
			receipt = {
				provider: this.name,
				handle,
				operationId,
				acceptedAt: Date.now(),
				status: "pending",
			};
			// This must durably commit before the first fallible erase-status request.
			await persist({ ...receipt });
		}
		let result: Awaited<ReturnType<BoatApi["getDeletionOperation"]>>;
		try {
			result = await this.api.getDeletionOperation(
				{ operationId: receipt.operationId },
				{ signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS) },
			);
		} catch {
			throw new PrivateProfileError("REVOCATION_INCOMPLETE");
		}
		const operation = result.operation;
		if (
			!operation ||
			operation.id !== receipt.operationId ||
			operation.kind !== "sandbox" ||
			operation.targetId !== handle
		) {
			throw new PrivateProfileError("REVOCATION_INCOMPLETE");
		}
		if (operation.status !== "completed") {
			if (!["pending", "processing", "blocked"].includes(operation.status)) {
				throw new PrivateProfileError("REVOCATION_INCOMPLETE");
			}
			return receipt;
		}
		const completedAt =
			operation.completedAt instanceof Date
				? operation.completedAt.getTime()
				: NaN;
		if (!Number.isSafeInteger(completedAt) || completedAt <= 0) {
			throw new PrivateProfileError("REVOCATION_INCOMPLETE");
		}
		const completed: RuntimeDeletionReceipt = {
			...receipt,
			status: "completed",
			completedAt,
		};
		await persist({ ...completed });
		this.privateDirs.delete(handle);
		return completed;
	}
}

/**
 * Deadline for a command request: Boat's own command timeout plus slack, so a
 * stalled API can't hang the caller (and keep the sandbox "in flight") forever.
 */
function commandDeadline(timeoutSeconds: number): AbortSignal {
	return AbortSignal.timeout(timeoutSeconds * 1000 + COMMAND_GRACE_MS);
}

/** Clamp a millisecond timeout to Boat's command window (default: the max). */
function commandTimeoutSeconds(timeoutMs?: number): number {
	if (!timeoutMs || timeoutMs <= 0) {
		return MAX_COMMAND_SECONDS;
	}
	return Math.max(
		1,
		Math.min(MAX_COMMAND_SECONDS, Math.ceil(timeoutMs / 1000)),
	);
}

function isBoatId(handle: string): boolean {
	return handle.startsWith("bx_");
}

function isNotFound(error: unknown): boolean {
	return error instanceof ResponseError && error.response.status === 404;
}
function sandboxName(recordId: string): string {
	return `${SANDBOX_NAME_PREFIX}${recordId}`;
}
/**
 * Boat accepts a name on create, but this SDK version drops it from the body.
 * Set there, a machine is traceable even if the create is never answered.
 */
function withSandboxName(name: string): InitOverrideFunction {
	return ({ init }) =>
		Promise.resolve({ body: { ...(init.body as object), name } as never });
}
/**
 * Boat's limits, "no machine ready" and "this account may not use that machine
 * type" answers: nothing was created.
 */
function isRefusal(error: ResponseError, message: string): boolean {
	return (
		error.response.status === 429 ||
		(error.response.status === 403 &&
			/machine_class_plan_required|trial_machine_class_not_allowed/.test(
				message,
			)) ||
		(error.response.status === 503 &&
			/limit_reached|no_ready_machine/.test(message))
	);
}
async function isCreationInProgress(error: unknown): Promise<boolean> {
	const cause = error instanceof Error ? error.cause : undefined;
	return (
		cause instanceof ResponseError &&
		cause.response.status === 409 &&
		(await captureBoatErrorFacts(cause)).code === "idempotency_in_progress"
	);
}
/** The request was cut off by its deadline before Boat answered. */
function isTimeout(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; current instanceof Error && depth < 5; depth++) {
		if (current.name === "TimeoutError") {
			return true;
		}
		current = current.cause;
	}
	return false;
}
/**
 * A 403 because of this API key: its scope doesn't include the action, or not
 * this sandbox. Boat doesn't say which one a delete-own key gets.
 */
async function isDeletionRefused(error: unknown): Promise<boolean> {
	if (!(error instanceof ResponseError) || error.response.status !== 403) {
		return false;
	}
	const { code } = await captureBoatErrorFacts(error);
	return (
		code === "api_key_action_forbidden" || code === "api_key_sandbox_forbidden"
	);
}

function boatCreationRequestHash(request: {
	org?: string;
	createSandboxRequest: unknown;
}): string {
	const canonical = JSON.stringify(request, (_key: string, value: unknown) => {
		if (value && typeof value === "object" && !Array.isArray(value)) {
			return Object.fromEntries(
				Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
			);
		}
		return value;
	});
	return createHash("sha256").update(canonical).digest("hex");
}
class BoatFileWriteError extends SandboxProviderError {
	public readonly code = "BOAT_FILE_WRITE_FAILED";
	public constructor(transient = false) {
		super(
			transient
				? "boat writeFile failed: HTTP 502 sandbox_direct_failed"
				: "boat writeFile failed: BOAT_FILE_WRITE_FAILED",
		);
	}
}
interface BoatErrorFacts {
	readonly code: string;
	readonly retryableDirect: boolean;
	readonly artifactTooLarge: boolean;
}
const boatErrorFactsCache = new WeakMap<Response, Promise<BoatErrorFacts>>();
const emptyBoatErrorFacts: BoatErrorFacts = Object.freeze({
	code: "",
	retryableDirect: false,
	artifactTooLarge: false,
});
function captureBoatErrorFacts(error: ResponseError): Promise<BoatErrorFacts> {
	const response = error.response;
	const cached = boatErrorFactsCache.get(response);
	if (cached) {
		return cached;
	}
	let finish!: (facts: BoatErrorFacts) => void;
	const pending = new Promise<BoatErrorFacts>((resolve) => {
		finish = resolve;
	});
	// Publish before the first clone/read so concurrent consumers share one parse.
	boatErrorFactsCache.set(response, pending);
	void (async () => {
		try {
			if (response.bodyUsed || response.body?.locked) {
				finish(emptyBoatErrorFacts);
				return;
			}
			const body = (await response.clone().json()) as {
				code?: unknown;
				message?: unknown;
				error?: { details?: { retryable?: unknown } };
			} | null;
			const allowed = new Set([
				"sandbox_direct_failed",
				"artifact_failed",
				"stop_failed",
				"api_key_action_forbidden",
				"api_key_sandbox_forbidden",
				"rate_limited",
				"limit_reached",
				"no_ready_machine",
				"type_too_small",
				"machine_class_plan_required",
				"trial_machine_class_not_allowed",
				"idempotency_in_progress",
				"idempotency_key_reused",
				"unknown_error",
			]);
			const code =
				typeof body?.code === "string" && allowed.has(body.code)
					? body.code
					: "";
			finish(
				Object.freeze({
					code,
					retryableDirect:
						response.status === 502 &&
						code === "sandbox_direct_failed" &&
						body?.error?.details?.retryable === true,
					artifactTooLarge:
						code === "artifact_failed" &&
						typeof body?.message === "string" &&
						/^Artifact is too large \(\d+ bytes > \d+\)\.?$/.test(body.message),
				}),
			);
		} catch {
			finish(emptyBoatErrorFacts);
		}
	})();
	return pending;
}
