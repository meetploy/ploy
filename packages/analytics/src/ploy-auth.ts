import { AnalyticsClient } from "./client.js";

import type { AnalyticsClientOptions, FlushResult } from "./client.js";
import type {
	EventContext,
	IngestBatch,
	Properties,
	AnalyticsIdentity,
} from "./wire.js";

export interface PloyAuthAnalyticsOptions extends AnalyticsClientOptions {
	authOrigin: string;
}
type IdentityMode = "anonymous" | "pending" | "verified" | "blocked";
export class PloyAuthAnalyticsClient {
	private readonly client: AnalyticsClient;
	private readonly sendFetch: typeof globalThis.fetch;
	private readonly origin: string;
	private readonly timeout: number;
	private readonly now: () => number;
	private consent = false;
	private mode: IdentityMode = "anonymous";
	private consentToken?: string;
	private consentExpiresAt = 0;
	private epoch = 0;
	private identityController?: AbortController;
	private closed = false;
	public constructor(options: PloyAuthAnalyticsOptions) {
		const url = new URL(options.authOrigin);
		if (
			url.origin !== options.authOrigin ||
			(url.protocol !== "https:" &&
				!(
					url.protocol === "http:" &&
					["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
				))
		) {
			throw new Error(
				"Ploy Auth requires an exact HTTPS origin (HTTP only on loopback)",
			);
		}
		this.origin = url.origin;
		this.requireExplicitConsent = options.requireExplicitConsent ?? false;
		this.correlate = options.correlate ?? true;
		this.sendFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
		this.timeout = options.timeoutMs ?? 5000;
		this.now = options.now ?? Date.now;
		this.client = new AnalyticsClient({
			...options,
			correlate: false,
			requireExplicitConsent: options.requireExplicitConsent ?? false,
			fetch: (input, init) => this.deliver(input, init),
		});
	}
	public async setConsent(granted: boolean): Promise<void> {
		this.consentDenied = !granted;
		if (this.closed || granted === this.consent) {
			return;
		}
		this.consent = granted;
		this.client.setConsent(granted);
		if (!granted) {
			await this.revokeIdentity();
		}
	}
	public async identifyPloyAuth(): Promise<void> {
		if (
			this.closed ||
			(!this.consent && (this.consentDenied || this.requireExplicitConsent))
		) {
			throw new Error(
				"Analytics collection consent is required before identity consent",
			);
		}
		if (!this.consent) {
			this.consent = true;
			this.client.setConsent(true);
		}
		this.client.setCorrelation(false);
		this.invalidateIdentity();
		this.client.reset();
		this.mode = "pending";
		const epoch = this.epoch;
		const anonymousId = this.client.getAnonymousId();
		const controller = new AbortController();
		this.identityController = controller;
		try {
			const response = await this.authRequest(
				"consent",
				{ consent: true, anonymousId },
				controller.signal,
			);
			const data: unknown = await response.json();
			const token = tokenResponse(data, "consentToken", this.now());
			if (epoch !== this.epoch || !this.consent || this.closed) {
				throw new Error("Identity consent cancelled");
			}
			this.consentToken = token.token;
			this.consentExpiresAt = token.expiresAt;
			this.mode = "verified";
			this.client.setCorrelation(this.correlate);
		} catch (error) {
			if (epoch === this.epoch) {
				this.mode = "blocked";
			}
			throw error;
		} finally {
			if (this.identityController === controller) {
				this.identityController = undefined;
			}
		}
	}
	public track(
		name: string,
		properties?: Properties,
		context?: EventContext,
		version = 1,
	): boolean {
		if (this.closed || this.mode === "pending" || this.mode === "blocked") {
			return false;
		}
		return this.client.track(name, properties, context, version);
	}
	public flush(): Promise<FlushResult> {
		return this.client.flush();
	}
	public async resetPloyAuth(): Promise<void> {
		if (this.closed) {
			return;
		}
		this.client.setCorrelation(false);
		this.client.reset();
		await this.revokeIdentity();
	}
	public reset(): Promise<void> {
		return this.resetPloyAuth();
	}
	public async teardown(options?: { flush?: boolean }): Promise<FlushResult> {
		if (!options?.flush) {
			this.invalidateIdentity();
		}
		const result = await this.client.teardown(options);
		this.closed = true;
		this.consent = false;
		this.invalidateIdentity();
		return result;
	}
	private invalidateIdentity(): void {
		this.epoch++;
		this.identityController?.abort();
		this.identityController = undefined;
		this.consentToken = undefined;
		this.consentExpiresAt = 0;
	}
	private async revokeIdentity(): Promise<void> {
		this.client.setCorrelation(false);
		const needed = this.mode !== "anonymous";
		this.invalidateIdentity();
		this.mode = "anonymous";
		if (needed) {
			await this.authRequest("revoke", { consent: false });
		}
	}
	private async deliver(
		input: Parameters<typeof globalThis.fetch>[0],
		init?: RequestInit,
	): Promise<Response> {
		if (this.mode === "anonymous") {
			return await this.sendFetch(input, init);
		}
		if (
			this.mode !== "verified" ||
			!this.consentToken ||
			this.consentExpiresAt <= this.now()
		) {
			if (this.mode === "verified") {
				this.blockIdentity(this.epoch);
			}
			return new Response(null, { status: 401 });
		}
		const epoch = this.epoch;
		const consentToken = this.consentToken;
		const signal = init?.signal ?? undefined;
		const batch = JSON.parse(String(init?.body)) as IngestBatch;
		const grantResponse = await this.authRequest(
			"grant",
			{ consentToken },
			signal,
			false,
		);
		if (!grantResponse.ok) {
			if (grantResponse.status === 401 || grantResponse.status === 403) {
				this.blockIdentity(epoch);
			}
			return grantResponse;
		}
		const grant = tokenResponse(
			await grantResponse.json(),
			"grant",
			this.now(),
		);
		if (
			epoch !== this.epoch ||
			this.mode !== "verified" ||
			!this.consent ||
			signal?.aborted
		) {
			return new Response(null, { status: 401 });
		}
		const response = await this.authRequest(
			"events",
			{ grant: grant.token, batch },
			signal,
			false,
		);
		if (response.status === 401 || response.status === 403) {
			this.blockIdentity(epoch);
		}
		return response;
	}
	private blockIdentity(epoch: number): void {
		if (epoch !== this.epoch) {
			return;
		}
		this.client.setCorrelation(false);
		this.invalidateIdentity();
		this.mode = "blocked";
		this.client.reset();
	}
	private async authRequest(
		action: "consent" | "grant" | "events" | "revoke",
		body: unknown,
		signal?: AbortSignal,
		requireOk = true,
	): Promise<Response> {
		const controller = new AbortController();
		const abort = () => {
			controller.abort();
		};
		if (signal?.aborted) {
			controller.abort();
		}
		signal?.addEventListener("abort", abort, { once: true });
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cancelled = new Promise<Response>((_, reject) => {
			controller.signal.addEventListener(
				"abort",
				() => {
					reject(
						new Error("Ploy Auth analytics request cancelled or timed out"),
					);
				},
				{ once: true },
			);
			timer = setTimeout(abort, this.timeout);
		});
		try {
			if (controller.signal.aborted) {
				throw new Error("Ploy Auth analytics request cancelled");
			}
			const response = await Promise.race([
				(async () => {
					const response = await this.sendFetch(
						`${this.origin}/_ploy/auth/analytics/${action}`,
						{
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify(body),
							credentials: "include",
							referrerPolicy: "no-referrer",
							redirect: "error",
							signal: controller.signal,
						},
					);
					if (action === "revoke") {
						void response.body?.cancel().catch(() => {});
					}
					if (!response.ok || (action !== "consent" && action !== "grant")) {
						return response;
					}
					const reader = response.body?.getReader();
					if (!reader) {
						throw new Error("Missing Ploy Auth token response body");
					}
					const cancelBody = () => {
						void reader.cancel().catch(() => {});
					};
					controller.signal.addEventListener("abort", cancelBody, {
						once: true,
					});
					if (controller.signal.aborted) {
						cancelBody();
					}
					const chunks: Uint8Array[] = [];
					let length = 0;
					try {
						while (true) {
							const chunk = await reader.read();
							if (controller.signal.aborted) {
								throw new Error("Ploy Auth token response cancelled");
							}
							if (chunk.done) {
								break;
							}
							length += chunk.value.byteLength;
							if (length > 4096) {
								throw new Error("Ploy Auth token response exceeds byte limit");
							}
							if (chunk.value.byteLength) {
								chunks.push(chunk.value);
							}
						}
					} finally {
						controller.signal.removeEventListener("abort", cancelBody);
						cancelBody();
					}
					const bytes = new Uint8Array(length);
					let offset = 0;
					for (const chunk of chunks) {
						bytes.set(chunk, offset);
						offset += chunk.byteLength;
					}
					return new Response(bytes, {
						status: response.status,
						headers: { "content-type": "application/json" },
					});
				})(),
				cancelled,
			]);
			if (requireOk && !response.ok) {
				throw new Error(
					`Ploy Auth analytics ${action} failed (${response.status})`,
				);
			}
			return response;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
		}
	}

	public identify(
		distinctId: string,
		traits: Omit<AnalyticsIdentity, "distinctId"> = {},
	): boolean {
		if (this.closed || this.consentDenied || this.mode !== "anonymous") {
			return false;
		}
		const accepted = this.client.identify(distinctId, traits);
		if (accepted) {
			this.consent = true;
			this.client.setCorrelation(this.correlate);
		}
		return accepted;
	}

	public fetch(
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> {
		return this.client.fetch(input, init);
	}

	private readonly requireExplicitConsent: boolean;
	private readonly correlate: boolean;
	private consentDenied = false;
}
function tokenResponse(
	data: unknown,
	field: "grant" | "consentToken",
	now: number,
): { token: string; expiresAt: number } {
	if (
		typeof data !== "object" ||
		data === null ||
		!(field in data) ||
		!("expiresAt" in data)
	) {
		throw new Error("Invalid Ploy Auth analytics token response");
	}
	const token: unknown = (data as Record<string, unknown>)[field];
	const expiry: unknown = data.expiresAt;
	if (
		typeof token !== "string" ||
		!/^[A-Za-z0-9_-]{43}$/.test(token) ||
		typeof expiry !== "string" ||
		!Number.isFinite(Date.parse(expiry)) ||
		Date.parse(expiry) <= now
	) {
		throw new Error("Invalid or expired Ploy Auth analytics token");
	}
	return {
		token,
		expiresAt: Math.min(
			Date.parse(expiry),
			now + (field === "grant" ? 60000 : 900000),
		),
	};
}
export function createPloyAuthAnalyticsClient(
	options: PloyAuthAnalyticsOptions,
): PloyAuthAnalyticsClient {
	return new PloyAuthAnalyticsClient(options);
}
