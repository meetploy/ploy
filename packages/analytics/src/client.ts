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
	/** Share consented, in-memory context with Web analytics and same-origin requests. */
	correlate?: boolean;
}
export class AnalyticsClient {
	private readonly transport: AnalyticsTransport;
	private anonymousId?: string;
	private identity?: AnalyticsIdentity;
	private readonly correlate: boolean;
	public constructor(options: AnalyticsClientOptions) {
		if (!/^pa_pub_[A-Za-z0-9_-]+$/.test(options.publicKey)) {
			throw new Error("Browser analytics requires a publish-only pa_pub_ key");
		}
		this.transport = new AnalyticsTransport(options.publicKey, options);
		this.correlate = options.correlate ?? false;
	}
	public setConsent(granted: boolean): void {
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
		if (!this.anonymousId) {
			return false;
		}
		const identity = normalizeAnalyticsIdentity({ ...traits, distinctId });
		if (this.identity && this.identity.distinctId !== identity.distinctId) {
			this.reset();
		}
		this.identity = identity;
		return this.track("$identify");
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
			this.correlate ? this.anonymousId : undefined,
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
		if (this.correlate && this.anonymousId) {
			clearAnalyticsContext(this.anonymousId);
		}
		this.identity = undefined;
	}
	private publishContext(): void {
		if (this.correlate && this.anonymousId) {
			publishAnalyticsContext(this.anonymousId);
		}
	}
}
export function createAnalyticsClient(
	options: AnalyticsClientOptions,
): AnalyticsClient {
	return new AnalyticsClient(options);
}
export type { FlushResult, TransportOptions } from "./transport.js";
