import {
	publishAnalyticsContext,
	clearAnalyticsContext,
	correlatedFetch,
} from "./correlation.js";
import { AnalyticsTransport } from "./transport.js";
import { normalizeAnalyticsIdentity } from "./wire.js";

import type { FlushResult, TransportOptions } from "./transport.js";
import type { EventContext, Properties, AnalyticsIdentity } from "./wire.js";

export interface AnalyticsClientOptions extends TransportOptions {
	publicKey: string;
	/** Defaults to sharing in-memory context after identify(); false disables linking. */
	correlate?: boolean;
	/** Require setConsent(true) before identify(), rather than activating on identification. */
	requireExplicitConsent?: boolean;
}
export class AnalyticsClient {
	private readonly transport: AnalyticsTransport;
	private anonymousId?: string;
	private identity?: AnalyticsIdentity;
	private correlate: boolean | undefined;
	private readonly requireExplicitConsent: boolean;
	private consentDenied = false;
	public constructor(options: AnalyticsClientOptions) {
		if (!/^pa_pub_[A-Za-z0-9_-]+$/.test(options.publicKey)) {
			throw new Error("Browser analytics requires a publish-only pa_pub_ key");
		}
		this.transport = new AnalyticsTransport(options.publicKey, options);
		this.correlate = options.correlate;
		this.requireExplicitConsent = options.requireExplicitConsent ?? false;
	}
	public setConsent(granted: boolean): void {
		this.consentDenied = !granted;
		if (granted === this.transport.consent) {
			return;
		}
		this.clearContext();
		this.transport.setConsent(granted);
		this.anonymousId = this.transport.consent
			? this.transport.uuid()
			: undefined;
		this.publishContext();
	}
	public identify(
		distinctId: string,
		traits: Omit<AnalyticsIdentity, "distinctId"> = {},
	): boolean {
		if (
			this.consentDenied ||
			(this.requireExplicitConsent && !this.transport.consent)
		) {
			return false;
		}
		const identity = normalizeAnalyticsIdentity({ ...traits, distinctId });
		if (!this.anonymousId) {
			this.setConsent(true);
		}
		if (!this.anonymousId) {
			return false;
		}
		if (this.identity && this.identity.distinctId !== identity.distinctId) {
			this.reset();
		}
		const previousIdentity = this.identity;
		this.identity = identity;
		try {
			const accepted = this.track("$identify");
			if (accepted) {
				this.publishContext();
			} else {
				this.identity = previousIdentity;
			}
			return accepted;
		} catch (error) {
			this.identity = previousIdentity;
			throw error;
		}
	}
	public track(
		name: string,
		properties?: Properties,
		context?: EventContext,
		version = 1,
	): boolean {
		if (!this.anonymousId) {
			return false;
		}
		return this.transport.track(
			name,
			this.anonymousId,
			properties,
			context,
			version,
			this.identity,
		);
	}
	/** Explicit instrumentation; never sends context to a different origin. */
	public fetch(
		input: RequestInfo | URL,
		init?: RequestInit,
	): Promise<Response> {
		return correlatedFetch(
			this.correlationEnabled() ? this.anonymousId : undefined,
			input,
			init,
		);
	}
	public reset(): void {
		this.clearContext();
		const consent = this.transport.consent;
		this.transport.setConsent(consent);
		this.anonymousId = consent ? this.transport.uuid() : undefined;
		this.publishContext();
	}
	public flush(): Promise<FlushResult> {
		return this.transport.flush();
	}
	public async teardown(options?: { flush?: boolean }): Promise<FlushResult> {
		this.clearContext();
		this.anonymousId = undefined;
		return await this.transport.teardown(options);
	}
	public getAnonymousId(): string | undefined {
		return this.anonymousId;
	}
	private clearContext(): void {
		if (this.anonymousId) {
			clearAnalyticsContext(this.anonymousId);
		}
		this.identity = undefined;
	}
	private publishContext(): void {
		if (this.correlationEnabled() && this.anonymousId) {
			publishAnalyticsContext(this.anonymousId);
		}
	}

	private correlationEnabled(): boolean {
		return this.correlate ?? this.identity !== undefined;
	}

	/** Change linking without changing collection or user identity. */
	public setCorrelation(enabled: boolean): void {
		if (this.anonymousId) {
			clearAnalyticsContext(this.anonymousId);
		}
		this.correlate = enabled;
		this.publishContext();
	}
}
export function createAnalyticsClient(
	options: AnalyticsClientOptions,
): AnalyticsClient {
	return new AnalyticsClient(options);
}
export type { FlushResult, TransportOptions } from "./transport.js";
