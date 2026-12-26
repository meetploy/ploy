import { fullHour } from "@meetploy/shared";

import type {
	AuthAfterHookName,
	AuthBeforeHookName,
	AuthHookName,
	AuthHookResponse,
} from "@meetploy/shared";

/** Largest user metadata, as JSON, a sign-up or a hook may store. */
export const AUTH_METADATA_MAX_BYTES = 1024;
/** Longest rejection message shown to the user. */
const MAX_REJECTION_MESSAGE = 300;

function hourOf(time: string): string {
	return fullHour(Date.parse(time)).toISOString();
}

/**
 * An event as a project with request logs off gets it: no address, and the
 * hour in which it happened. The times of the user are cut too, because a
 * sign-up or a change just set them.
 */
export function anonymousHookEvent<T extends object>(event: T): T {
	const cut: T & { ip?: unknown; occurredAt?: unknown; user?: unknown } = {
		...event,
	};
	if ("ip" in cut) {
		cut.ip = null;
	}
	if (typeof cut.occurredAt === "string") {
		cut.occurredAt = hourOf(cut.occurredAt);
	}
	if (cut.user && typeof cut.user === "object") {
		const user: { createdAt?: unknown; updatedAt?: unknown } = { ...cut.user };
		if (typeof user.createdAt === "string") {
			user.createdAt = hourOf(user.createdAt);
		}
		if (typeof user.updatedAt === "string") {
			user.updatedAt = hourOf(user.updatedAt);
		}
		cut.user = user;
	}
	return cut;
}

/** A before hook's answer: refuse with `message`, or allow with new `metadata`. */
export interface AuthHookDecision {
	allow: boolean;
	message: string | null;
	/** Present when the hook replaced the metadata. */
	metadata?: Record<string, unknown> | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize what a before hook returned: nothing or `true` allows, `false` or
 * `{ allow: false, message }` refuses, `{ metadata }` replaces the metadata.
 * Throws for anything else.
 */
export function parseAuthHookDecision(result: unknown): AuthHookDecision {
	if (result === null || result === undefined || result === true) {
		return { allow: true, message: null };
	}
	if (result === false) {
		return { allow: false, message: null };
	}
	if (
		!isPlainObject(result) ||
		Object.keys(result).some(
			(key) => !["allow", "message", "metadata"].includes(key),
		) ||
		(result.allow !== undefined && typeof result.allow !== "boolean") ||
		(result.message !== undefined && typeof result.message !== "string")
	) {
		throw new Error("returned an unexpected value");
	}
	if (result.allow === false) {
		const message =
			typeof result.message === "string"
				? result.message.trim().slice(0, MAX_REJECTION_MESSAGE)
				: "";
		return { allow: false, message: message || null };
	}
	if (result.metadata === undefined) {
		return { allow: true, message: null };
	}
	const { metadata } = result;
	if (
		metadata !== null &&
		(!isPlainObject(metadata) ||
			new TextEncoder().encode(JSON.stringify(metadata)).byteLength >
				AUTH_METADATA_MAX_BYTES)
	) {
		throw new Error(
			`returned metadata that is not an object of at most ${String(AUTH_METADATA_MAX_BYTES)} bytes`,
		);
	}
	return { allow: true, message: null, metadata };
}

/** A before hook gets this long to answer before the action fails closed. */
export const AUTH_BEFORE_HOOK_TIMEOUT_MS = 5_000;
/** Each delivery attempt of an after hook gets this long. */
export const AUTH_AFTER_HOOK_TIMEOUT_MS = 10_000;
/** Waits before the 2nd and 3rd delivery attempt of a failed after hook. */
export const AUTH_AFTER_HOOK_RETRY_DELAYS_MS = [2_000, 10_000];

/** Calls one hook in the deployment's worker and returns its HTTP answer. */
export type AuthHookCall = (
	name: AuthHookName,
	event: object,
	signal: AbortSignal,
) => Promise<Response>;

export class AuthHookFailedError extends Error {
	public constructor(
		public readonly hook: AuthHookName,
		message: string,
	) {
		super(message);
		this.name = "AuthHookFailedError";
	}
}

/**
 * Runs a project's auth hooks. `before` resolves to the hook's decision (allow
 * when the worker exports no such hook) and rejects with an
 * AuthHookFailedError when the hook throws, times out or answers something
 * invalid. `after` never rejects: it retries and reports the last failure.
 */
export interface AuthHooksRuntime {
	before: (
		name: AuthBeforeHookName,
		event: object,
	) => Promise<AuthHookDecision>;
	after: (name: AuthAfterHookName, event: object) => Promise<void>;
}

export interface CreateAuthHooksOptions {
	call: AuthHookCall;
	onError?: (error: AuthHookFailedError, attempt: number) => void;
	beforeTimeoutMs?: number;
	afterTimeoutMs?: number;
	retryDelaysMs?: number[];
}

async function invoke(
	call: AuthHookCall,
	name: AuthHookName,
	event: object,
	timeoutMs: number,
): Promise<unknown> {
	const controller = new AbortController();
	const deadline = performance.now() + timeoutMs;
	const timeoutError = new DOMException(
		"Auth hook deadline exceeded",
		"TimeoutError",
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				controller.abort(timeoutError);
				reject(timeoutError);
			}, timeoutMs);
		});
		return await Promise.race([
			timeout,
			(async () => {
				const response = await call(name, event, controller.signal);
				const body = await readHookResponse(response, name, controller.signal);
				// Completion can beat an overdue timer after the event loop was blocked.
				if (performance.now() >= deadline) {
					controller.abort(timeoutError);
					throw timeoutError;
				}
				if (
					!response.ok ||
					body?.success !== true ||
					(body.skipped !== undefined && typeof body.skipped !== "boolean")
				) {
					throw new AuthHookFailedError(
						name,
						typeof body?.error === "string"
							? body.error
							: `${name} failed (HTTP ${String(response.status)})`,
					);
				}
				return body.skipped ? null : (body.result ?? null);
			})(),
		]);
	} catch (error) {
		if (error instanceof AuthHookFailedError) {
			throw error;
		}
		throw new AuthHookFailedError(
			name,
			controller.signal.aborted
				? `${name} did not answer within ${String(timeoutMs)}ms`
				: `${name} could not be reached: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * One delivery attempt of an after hook. Rejects with an AuthHookFailedError
 * when the hook throws, times out or cannot be reached.
 */
export async function callAuthAfterHook(
	call: AuthHookCall,
	name: AuthAfterHookName,
	event: object,
	timeoutMs = AUTH_AFTER_HOOK_TIMEOUT_MS,
): Promise<void> {
	await invoke(call, name, event, timeoutMs);
}

export function createAuthHooks(
	options: CreateAuthHooksOptions,
): AuthHooksRuntime {
	const beforeTimeoutMs =
		options.beforeTimeoutMs ?? AUTH_BEFORE_HOOK_TIMEOUT_MS;
	const afterTimeoutMs = options.afterTimeoutMs ?? AUTH_AFTER_HOOK_TIMEOUT_MS;
	const retryDelaysMs =
		options.retryDelaysMs ?? AUTH_AFTER_HOOK_RETRY_DELAYS_MS;
	return {
		async before(name, event) {
			try {
				const result = await invoke(options.call, name, event, beforeTimeoutMs);
				try {
					return parseAuthHookDecision(result);
				} catch (error) {
					throw new AuthHookFailedError(
						name,
						`${name} ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			} catch (error) {
				if (error instanceof AuthHookFailedError) {
					options.onError?.(error, 1);
				}
				throw error;
			}
		},
		async after(name, event) {
			for (let attempt = 1; ; attempt++) {
				try {
					await invoke(options.call, name, event, afterTimeoutMs);
					return;
				} catch (error) {
					const delay = retryDelaysMs[attempt - 1];
					if (delay === undefined) {
						options.onError?.(
							error instanceof AuthHookFailedError
								? error
								: new AuthHookFailedError(name, String(error)),
							attempt,
						);
						return;
					}
					await new Promise((resolve) => setTimeout(resolve, delay));
				}
			}
		},
	};
}
async function readHookResponse(
	response: Response,
	name: AuthHookName,
	signal: AbortSignal,
): Promise<AuthHookResponse | null> {
	if (!response.body) {
		return null;
	}
	const reader = response.body.getReader();
	const cancel = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	const decoder = new TextDecoder();
	let text = "";
	let total = 0;
	try {
		signal.throwIfAborted();
		while (true) {
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) {
				break;
			}
			total += value.byteLength;
			if (total > 16 * 1024) {
				throw new AuthHookFailedError(
					name,
					`${name} response exceeds 16384 bytes`,
				);
			}
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		try {
			return JSON.parse(text) as AuthHookResponse;
		} catch {
			throw new AuthHookFailedError(name, `${name} returned invalid JSON`);
		}
	} catch (error) {
		cancel();
		throw error;
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
}
