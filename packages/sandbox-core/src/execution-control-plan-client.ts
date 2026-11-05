import { randomBytes } from "node:crypto";
import { createPublicKey } from "node:crypto";

import {
	ExecutionAuthorityError,
	executionSignedBytes,
} from "./execution-authority.js";
import {
	signExecutionControlPlanRequest,
	verifyExecutionControlPlanRequest,
	verifyExecutionControlPlanReply,
} from "./execution-control-plan.js";
import { currentAuthorizationSubjectSchema } from "./execution-proof-contract.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";
import { snapshotExecutionRequestSigner } from "./execution-request-signer.js";

import type {
	ExecutionControlPlanRequest,
	ExecutionControlPlanReply,
} from "./execution-control-plan.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

export const EXECUTION_CONTROL_PLAN_PATH =
	"/internal/authority/v2/control-plan";
export interface ExecutionControlPlanClientOptions {
	/** Operator-owned enrolled Source origin, never a task URL. */
	origin: string;
	readCurrentTrust: () => Promise<ExecutionRegistrationPublicTrust>;
	signer: { issuerId: string; keyId: string; privateKey: string };
	transport?: typeof fetch;
	clock?: () => number;
	monotonic?: () => number;
}
export interface ExecutionControlPlanRead {
	subject: ExecutionControlPlanRequest["subject"];
	contentHash: string;
	idempotencyKey: string;
	controlRequestHash: string;
	expectedPlan: ExecutionControlPlanRequest["expectedPlan"];
	/** Required Root nonce at per-use checks. Resolve may generate a fresh nonce. */
	nonce?: string;
}
export interface ExecutionControlPlanWindow {
	/** Original INTERNAL request entry clocks; never parsed from HTTP JSON. */
	wallStart: number;
	monotonicStart: number;
	/** Original claim/envelope expiry. This caller cannot renew it. */
	expiresAt: number;
}
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROL_PLAN_UNAVAILABLE");
}
/** Platform-only signed READ transport. It never resolves a plan from the signed caller body or authorizes an effect. */
export class ExecutionControlPlanClient {
	private readonly origin: string;
	private readonly options: ExecutionControlPlanClientOptions;
	public constructor(options: ExecutionControlPlanClientOptions) {
		let url: URL;
		try {
			url = new URL(options.origin);
		} catch {
			throw new ExecutionAuthorityError("EXECUTION_CONTROL_PLAN_UNAVAILABLE");
		}
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			url.pathname !== "/"
		) {
			unavailable();
		}
		this.origin = url.origin;
		this.options = Object.freeze({
			...options,
			signer: snapshotExecutionRequestSigner(options.signer),
		});
	}
	public async read(
		raw: ExecutionControlPlanRead,
		window: ExecutionControlPlanWindow,
	): Promise<ExecutionControlPlanReply> {
		const clock = this.options.clock ?? Date.now,
			monotonic = this.options.monotonic ?? (() => performance.now());
		const input = snapshot(raw),
			original = Object.freeze(snapshot(window));
		const deadline = Math.min(
			original.wallStart + 250,
			original.expiresAt,
			input.subject.executionExpiresAt,
		);
		const budget = deadline - original.wallStart;
		const abort = new AbortController();
		let closed = false,
			timer: ReturnType<typeof setTimeout> | undefined;
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		let responseBody: ReadableStream<Uint8Array> | null = null;
		const cancel = () => {
			abort.abort();
			if (reader) {
				void reader.cancel().catch(() => undefined);
			} else {
				void responseBody?.cancel().catch(() => undefined);
			}
		};
		const fail = (): never => {
			closed = true;
			cancel();
			return unavailable();
		};
		const check = () => {
			const wall = clock(),
				mono = monotonic(),
				elapsed = mono - original.monotonicStart;
			if (
				closed ||
				!Number.isSafeInteger(original.wallStart) ||
				!Number.isSafeInteger(original.expiresAt) ||
				!Number.isFinite(original.monotonicStart) ||
				!Number.isSafeInteger(wall) ||
				!Number.isFinite(mono) ||
				wall < original.wallStart ||
				wall >= deadline ||
				elapsed < 0 ||
				elapsed >= budget ||
				wall - original.wallStart >= budget
			) {
				fail();
			}
		};
		try {
			executionSignedBytes(raw);
			currentAuthorizationSubjectSchema.parse(input.subject);
			if (input.expectedPlan !== null && !input.nonce) {
				return fail();
			}
			check();
			const operation = (async () => {
				const trust = executionRegistrationPublicTrustSchema.parse(
					await this.options.readCurrentTrust(),
				);
				check();
				const signer = this.options.signer,
					keys = trust.keys.filter(
						(key) =>
							key.status === "active" &&
							key.role === "platform-request" &&
							key.issuerId === signer.issuerId &&
							key.keyId === signer.keyId,
					);
				if (
					keys.length !== 1 ||
					createPublicKey(signer.privateKey)
						.export({ type: "spki", format: "pem" })
						.toString() !== keys[0].publicKey
				) {
					return fail();
				}
				const key = keys[0];
				const request = signExecutionControlPlanRequest(
					{
						version: 2,
						authorityClass: "platform-control-plan-request",
						purpose: "execution-recovery",
						action: "read-control-plan",
						audience: `backend-execution:${trust.backendDeploymentId}:v2`,
						platformIssuerId: signer.issuerId,
						keyId: key.keyId,
						keyRevision: key.keyRevision,
						registryRevision: key.registryRevision,
						backendDeploymentId: trust.backendDeploymentId,
						subject: input.subject,
						contentHash: input.contentHash,
						idempotencyKey: input.idempotencyKey,
						controlRequestHash: input.controlRequestHash,
						mode: input.expectedPlan === null ? "resolve" : "check",
						expectedPlan: input.expectedPlan,
						nonce: input.nonce ?? randomBytes(32).toString("base64url"),
						issuedAt: clock(),
						expiresAt: deadline,
					},
					signer.privateKey,
				);
				verifyExecutionControlPlanRequest(request, trust, clock());
				check();
				const response = await (this.options.transport ?? fetch)(
					new URL(EXECUTION_CONTROL_PLAN_PATH, this.origin),
					{
						method: "POST",
						redirect: "error",
						signal: abort.signal,
						headers: { "content-type": "application/json" },
						body: executionSignedBytes(request).toString("utf8"),
					},
				);
				responseBody = response.body;
				check();
				if (!response.ok || response.redirected || !responseBody) {
					return fail();
				}
				const length = response.headers.get("content-length");
				if (
					length !== null &&
					(!/^\d+$/.test(length) || Number(length) > 512 * 1024)
				) {
					return fail();
				}
				reader = responseBody.getReader();
				const parts: Uint8Array[] = [];
				let bytes = 0;
				while (true) {
					check();
					const part = await reader.read();
					check();
					if (part.done) {
						break;
					}
					bytes += part.value.byteLength;
					if (bytes > 512 * 1024) {
						return fail();
					}
					parts.push(part.value);
				}
				const text = new TextDecoder("utf-8", { fatal: true }).decode(
					Buffer.concat(parts, bytes),
				);
				check();
				const freshTrust = executionRegistrationPublicTrustSchema.parse(
					await this.options.readCurrentTrust(),
				);
				check();
				const reply = verifyExecutionControlPlanReply(
					text,
					request,
					freshTrust,
					clock(),
				);
				check();
				return reply;
			})();
			const timeout = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => {
						closed = true;
						cancel();
						reject(
							new ExecutionAuthorityError("EXECUTION_CONTROL_PLAN_UNAVAILABLE"),
						);
					},
					Math.max(
						0,
						Math.min(
							deadline - clock(),
							budget - (monotonic() - original.monotonicStart),
						),
					),
				);
			});
			const reply = await Promise.race([operation, timeout]);
			check();
			return reply;
		} catch {
			return fail();
		} finally {
			closed = true;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
			cancel();
		}
	}
}
function snapshot<T>(value: T): T {
	try {
		executionSignedBytes(value);
		return structuredClone(value);
	} catch {
		return unavailable();
	}
}
