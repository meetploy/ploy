import { AnalyticsTransport } from "./transport.js";

import type { FlushResult, TransportOptions } from "./transport.js";
import type { EventContext, Properties } from "./wire.js";

export interface AnalyticsClientOptions extends TransportOptions {
	publicKey: string;
}
export class AnalyticsClient {
	private readonly transport: AnalyticsTransport;
	private anonymousId?: string;
	public constructor(options: AnalyticsClientOptions) {
		if (!/^pa_pub_[A-Za-z0-9_-]+$/.test(options.publicKey)) {
			throw new Error("Browser analytics requires a publish-only pa_pub_ key");
		}
		this.transport = new AnalyticsTransport(options.publicKey, options);
	}
	public setConsent(granted: boolean): void {
		if (granted === this.transport.consent) {
			return;
		}
		this.transport.setConsent(granted);
		this.anonymousId = this.transport.consent
			? this.transport.uuid()
			: undefined;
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
		);
	}
	public reset(): void {
		const consent = this.transport.consent;
		this.transport.setConsent(consent);
		this.anonymousId = consent ? this.transport.uuid() : undefined;
	}
	public flush(): Promise<FlushResult> {
		return this.transport.flush();
	}
	public async teardown(options?: { flush?: boolean }): Promise<FlushResult> {
		this.anonymousId = undefined;
		return await this.transport.teardown(options);
	}

	public getAnonymousId(): string | undefined {
		return this.anonymousId;
	}
}
export function createAnalyticsClient(
	options: AnalyticsClientOptions,
): AnalyticsClient {
	return new AnalyticsClient(options);
}
export type { FlushResult, TransportOptions } from "./transport.js";
