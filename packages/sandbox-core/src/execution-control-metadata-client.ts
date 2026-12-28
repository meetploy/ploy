import { randomBytes } from "node:crypto";

import {
	ExecutionAuthorityError,
	executionSignedBytes,
} from "./execution-authority.js";
import {
	signExecutionControlMetadataRequest,
	verifyExecutionControlMetadataRequest,
	verifyExecutionControlMetadataReply,
} from "./execution-control-metadata.js";
import { currentAuthorizationSubjectSchema } from "./execution-proof-contract.js";
import { executionRegistrationPublicTrustSchema } from "./execution-registration.js";
import { snapshotExecutionRequestSigner } from "./execution-request-signer.js";

import type { ExecutionControlMetadataReply } from "./execution-control-metadata.js";
import type { ExecutionRegistrationPublicTrust } from "./execution-registration.js";

export const EXECUTION_CONTROL_METADATA_PATH =
	"/execution-backends/control-metadata";
export interface ExecutionControlMetadataClientOptions {
	/** Operator-configured platform origin, never supplied by a task, worker or request body. */
	origin: string;
	readCurrentTrust: () => Promise<ExecutionRegistrationPublicTrust>;
	/** Existing Source backend-response identity; revisions come ONLY from current public trust. */
	signer: { issuerId: string; keyId: string; privateKey: string };
	transport?: typeof fetch;
	clock?: () => number;
	monotonic?: () => number;
}
function unavailable(): never {
	throw new ExecutionAuthorityError("EXECUTION_CONTROL_METADATA_UNAVAILABLE");
}

/** Backend-only signed read. No automatic retry, pin fabrication, operation claim, create, wake or Root effect. */
export class ExecutionControlMetadataClient {
	private readonly origin: string;
	private readonly options: ExecutionControlMetadataClientOptions;
	public constructor(options: ExecutionControlMetadataClientOptions) {
		let url: URL;
		try {
			url = new URL(options.origin);
		} catch {
			throw new ExecutionAuthorityError(
				"EXECUTION_CONTROL_METADATA_UNAVAILABLE",
			);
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
		rawSubject: unknown,
		contentHash: string,
		idempotencyKey: string,
	): Promise<ExecutionControlMetadataReply> {
		const clock = this.options.clock ?? Date.now,
			monotonic = this.options.monotonic ?? (() => performance.now());
		const wallStart = clock(),
			started = monotonic();
		const controller = new AbortController();
		let closed = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		let activeBody: ReadableStream<Uint8Array> | null = null;
		const cancel = () => {
			controller.abort();
			if (activeReader) {
				void activeReader.cancel().catch(() => undefined);
			} else {
				void activeBody?.cancel().catch(() => undefined);
			}
		};
		try {
			executionSignedBytes(rawSubject);
			const subject = currentAuthorizationSubjectSchema.parse(rawSubject);
			const deadline = Math.min(wallStart + 30000, subject.executionExpiresAt);
			const budget = deadline - wallStart;
			const checkTime = () => {
				const wall = clock(),
					elapsed = monotonic() - started;
				if (
					closed ||
					!Number.isSafeInteger(wallStart) ||
					!Number.isSafeInteger(wall) ||
					wall < wallStart ||
					wall >= deadline ||
					!Number.isFinite(elapsed) ||
					elapsed < 0 ||
					elapsed >= budget ||
					wall - wallStart >= budget
				) {
					closed = true;
					cancel();
					return unavailable();
				}
			};
			checkTime();
			const operation = (async () => {
				const trust = executionRegistrationPublicTrustSchema.parse(
					await this.options.readCurrentTrust(),
				);
				checkTime();
				const signer = this.options.signer;
				const keys = trust.keys.filter(
					(key) =>
						key.status === "active" &&
						key.role === "backend-response" &&
						key.issuerId === signer.issuerId &&
						key.keyId === signer.keyId,
				);
				if (keys.length !== 1) {
					return unavailable();
				}
				const key = keys[0];
				const request = signExecutionControlMetadataRequest(
					{
						assertion: {
							version: 2,
							authorityClass: "read",
							purpose: "execution-recovery",
							audience: "ploy:execution-read:v1",
							action: "metadata",
							issuerId: signer.issuerId,
							issuerRevision: key.issuerRevision,
							keyId: key.keyId,
							keyRevision: key.keyRevision,
							registryRevision: key.registryRevision,
							allocationId: subject.allocationId,
							attemptId: subject.attemptId,
							epoch: subject.epoch,
							bootId: subject.bootId,
							contentHash,
							scopeHash: subject.assignedScopeHash,
							allocationIssuerId: subject.allocationIssuerId,
							idempotencyKey,
							nonce: randomBytes(32).toString("base64url"),
							issuedAt: clock(),
							expiresAt: deadline,
						},
						subject,
					},
					signer.privateKey,
				);
				verifyExecutionControlMetadataRequest(request, trust, clock());
				checkTime();
				const transport = this.options.transport ?? fetch;
				checkTime();
				const response = await transport(
					this.origin + EXECUTION_CONTROL_METADATA_PATH,
					{
						method: "POST",
						redirect: "manual",
						signal: controller.signal,
						headers: {
							"Content-Type": "application/json",
							"Cache-Control": "no-store",
						},
						body: JSON.stringify(request),
					},
				);
				if (
					response.redirected ||
					(response.status >= 300 && response.status < 400)
				) {
					try {
						void response.body?.cancel().catch(() => undefined);
					} catch {
						// Cleanup must not replace or delay redirect rejection.
					}
					throw new TypeError("Redirect response rejected");
				}
				activeBody = response.body;
				checkTime();
				if (response.status !== 200 || !response.body) {
					return unavailable();
				}
				const reader = response.body.getReader(),
					chunks: Buffer[] = [];
				activeReader = reader;
				let bytes = 0;
				let text: string;
				try {
					for (;;) {
						const next = await reader.read();
						checkTime();
						if (next.done) {
							break;
						}
						bytes += next.value.byteLength;
						if (bytes > 1024 * 1024) {
							return unavailable();
						}
						chunks.push(Buffer.from(next.value));
					}
					text = new TextDecoder("utf-8", { fatal: true }).decode(
						Buffer.concat(chunks),
					);
				} finally {
					void reader.cancel().catch(() => undefined);
					reader.releaseLock();
					if (activeReader === reader) {
						activeReader = undefined;
					}
				}
				checkTime();
				const current = executionRegistrationPublicTrustSchema.parse(
					await this.options.readCurrentTrust(),
				);
				checkTime();
				const result = verifyExecutionControlMetadataReply(
					text,
					request,
					current,
					clock(),
				);
				checkTime();
				return result;
			})();
			const timeout = new Promise<never>((_resolve, reject) => {
				const remaining = Math.max(
					0,
					Math.min(deadline - clock(), budget - (monotonic() - started)),
				);
				timer = setTimeout(() => {
					closed = true;
					cancel();
					reject(
						new ExecutionAuthorityError(
							"EXECUTION_CONTROL_METADATA_UNAVAILABLE",
						),
					);
				}, remaining);
			});
			const result = await Promise.race([operation, timeout]);
			checkTime();
			return result;
		} catch {
			closed = true;
			cancel();
			return unavailable();
		} finally {
			closed = true;
			cancel();
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}
}
