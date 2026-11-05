import { randomBytes } from "node:crypto";

import { ExecutionAuthorityError } from "./execution-authority.js";
import {
	signExecutionProofRequest,
	signExecutionReadyPublication,
	verifyExecutionProofResponse,
	verifyExecutionReadyPublication,
	verifyExecutionReadyPublicationResponse,
	verifyPlatformExecutionProofRequest,
} from "./execution-proof-auth.js";
import {
	EXECUTION_PROOF_PATH,
	EXECUTION_READY_PUBLICATION_PATH,
} from "./execution-proof-contract.js";
import { snapshotExecutionRequestSigner } from "./execution-request-signer.js";

import type { ExecutionProofVerificationContext } from "./execution-proof-auth.js";
import type {
	ExecutionProofRequest,
	ExecutionProofResponse,
	ExecutionReadyPublicationResponse,
} from "./execution-proof-contract.js";

export interface ExecutionProofClientOptions {
	/** Derived from the registered backend deployment by platform code, NEVER request JSON. */
	origin: string;
	/** Must read CURRENT trusted committed registry/delegation, not startup worker flags. */
	readCurrentTrust: () => Promise<ExecutionProofVerificationContext>;
	requestSigner: {
		issuerId: string;
		keyId: string;
		keyRevision: number;
		registryRevision: number;
		privateKey: string;
	};
	transport?: typeof fetch;
	clock?: () => number;
	/** Synthetic owned loopback fixtures only; production origins always require HTTPS. */
	allowLocalHttp?: boolean;
}

async function bounded<T>(
	promise: Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	if (signal.aborted) {
		throw new ExecutionAuthorityError("EXECUTION_PROOF_UNAVAILABLE");
	}
	let abort: (() => void) | undefined;
	const cancelled = new Promise<never>((_resolve, reject) => {
		abort = () =>
			reject(new ExecutionAuthorityError("EXECUTION_PROOF_UNAVAILABLE"));
		signal.addEventListener("abort", abort, { once: true });
	});
	try {
		return await Promise.race([promise, cancelled]);
	} finally {
		if (abort) {
			signal.removeEventListener("abort", abort);
		}
	}
}
async function responseText(
	response: Response,
	signal: AbortSignal,
): Promise<string> {
	if (!response.ok || !response.body) {
		void response.body?.cancel().catch(() => undefined);
		throw new ExecutionAuthorityError("EXECUTION_PROOF_UNAVAILABLE");
	}
	const reader = response.body.getReader();
	const chunks: Buffer[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const next = await bounded(reader.read(), signal);
			if (next.done) {
				break;
			}
			bytes += next.value.byteLength;
			if (bytes > 1024 * 1024) {
				throw new ExecutionAuthorityError("EXECUTION_PROOF_UNAVAILABLE");
			}
			chunks.push(Buffer.from(next.value));
		}
		return new TextDecoder("utf-8", { fatal: true }).decode(
			Buffer.concat(chunks),
		);
	} finally {
		void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}

/** Backend-only actual signed transport. No worker namespace, implicit enrollment or retries. */
export class ExecutionProofClient {
	readonly #origin: string;
	readonly #options: ExecutionProofClientOptions;
	public constructor(options: ExecutionProofClientOptions) {
		let origin: URL;
		try {
			origin = new URL(options.origin);
		} catch {
			throw new ExecutionAuthorityError("EXECUTION_PROOF_ORIGIN_INVALID");
		}
		const local =
			options.allowLocalHttp === true &&
			origin.protocol === "http:" &&
			["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);
		if (
			(origin.protocol !== "https:" && !local) ||
			origin.username ||
			origin.password ||
			origin.search ||
			origin.hash ||
			origin.pathname !== "/"
		) {
			throw new ExecutionAuthorityError("EXECUTION_PROOF_ORIGIN_INVALID");
		}
		this.#origin = origin.origin;
		this.#options = Object.freeze({
			...options,
			requestSigner: snapshotExecutionRequestSigner(options.requestSigner),
		});
	}
	#now(): number {
		return (this.#options.clock ?? Date.now)();
	}
	#header(
		context: ExecutionProofVerificationContext,
		nonce: string,
		expiresAt: number,
	) {
		return {
			version: 2,
			authorityClass: "platform-proof-request",
			platformIssuerId: this.#options.requestSigner.issuerId,
			keyId: this.#options.requestSigner.keyId,
			keyRevision: this.#options.requestSigner.keyRevision,
			registryRevision: this.#options.requestSigner.registryRevision,
			backendDeploymentId: context.backendDeploymentId,
			purpose: "execution-recovery",
			audience: `phantom:authority:${context.backendDeploymentId}:v2`,
			nonce,
			issuedAt: this.#now(),
			expiresAt,
		};
	}
	async #post(
		path: string,
		value: unknown,
		signal: AbortSignal,
	): Promise<string> {
		const response = await bounded(
			(this.#options.transport ?? fetch)(this.#origin + path, {
				method: "POST",
				redirect: "manual",
				signal,
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": "no-store",
				},
				body: JSON.stringify(value),
			}),
			signal,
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
		return await responseText(response, signal);
	}
	public async request(
		action: ExecutionProofRequest["action"],
		subject: unknown,
		nonce = randomBytes(32).toString("base64url"),
	): Promise<ExecutionProofResponse> {
		const start = performance.now();
		const budget = action === "current-authorization" ? 250 : 30000;
		const signal = AbortSignal.timeout(budget);
		const context = await bounded(this.#options.readCurrentTrust(), signal);
		const request = signExecutionProofRequest(
			{
				...this.#header(context, nonce, this.#now() + budget),
				action,
				subject,
			},
			this.#options.requestSigner.privateKey,
		);
		verifyPlatformExecutionProofRequest(request, context, this.#now());
		const raw = await this.#post(EXECUTION_PROOF_PATH, request, signal);
		const current = await bounded(this.#options.readCurrentTrust(), signal);
		verifyPlatformExecutionProofRequest(request, current, this.#now());
		const result = verifyExecutionProofResponse(
			raw,
			request,
			current,
			this.#now(),
		);
		if (performance.now() - start >= budget) {
			throw new ExecutionAuthorityError("EXECUTION_PROOF_UNAVAILABLE");
		}
		return result;
	}
	public async publishReady(
		subject: unknown,
		nonce = randomBytes(32).toString("base64url"),
	): Promise<ExecutionReadyPublicationResponse> {
		const signal = AbortSignal.timeout(30000);
		const context = await bounded(this.#options.readCurrentTrust(), signal);
		const request = signExecutionReadyPublication(
			{
				...this.#header(context, nonce, this.#now() + 30000),
				action: "publish-ready",
				subject,
			},
			this.#options.requestSigner.privateKey,
		);
		verifyExecutionReadyPublication(request, context, this.#now());
		// Persist this exact intent before dispatch. Lost ACK reconciles with read-only load-ready.
		try {
			const raw = await this.#post(
				EXECUTION_READY_PUBLICATION_PATH,
				request,
				signal,
			);
			const current = await bounded(this.#options.readCurrentTrust(), signal);
			verifyExecutionReadyPublication(request, current, this.#now());
			return verifyExecutionReadyPublicationResponse(
				raw,
				request,
				current,
				this.#now(),
			);
		} catch {
			throw new ExecutionAuthorityError("EXECUTION_PUBLICATION_UNCERTAIN");
		}
	}
}
