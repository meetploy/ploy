import { AnalyticsTransport } from "./transport.js";

import type { FlushResult, TransportOptions } from "./transport.js";
import type {
	AnalyticsIdentity,
	AnalyticsRevenue,
	EventContext,
	Properties,
} from "./wire.js";

export interface AnalyticsServerOptions extends TransportOptions {
	secretKey: string;
}
export interface ServerEventOptions {
	anonymousId: string;
	identity?: AnalyticsIdentity;
	properties?: Properties;
	/** Counts toward the Revenue report. Use `$refund` with a negative amount for refunds. */
	revenue?: AnalyticsRevenue;
	context?: EventContext;
	version?: number;
}
export class AnalyticsServer {
	private readonly transport: AnalyticsTransport;
	public constructor(options: AnalyticsServerOptions) {
		if (!/^pa_srv_[A-Za-z0-9_-]+$/.test(options.secretKey)) {
			throw new Error("Server analytics requires a secret pa_srv_ key");
		}
		this.transport = new AnalyticsTransport(options.secretKey, options);
	}
	public setConsent(granted: boolean): void {
		if (granted !== this.transport.consent) {
			this.transport.setConsent(granted);
		}
	}
	public track(name: string, options: ServerEventOptions): boolean {
		return this.transport.track(
			name,
			options.anonymousId,
			options.properties,
			options.context,
			options.version,
			options.identity,
			options.revenue,
		);
	}
	public reset(): void {
		this.transport.setConsent(this.transport.consent);
	}
	public flush(): Promise<FlushResult> {
		return this.transport.flush();
	}
	public teardown(options?: { flush?: boolean }): Promise<FlushResult> {
		return this.transport.teardown(options);
	}

	public identify(
		anonymousId: string,
		distinctId: string,
		traits: Omit<AnalyticsIdentity, "distinctId"> = {},
	): boolean {
		return this.track("$identify", {
			anonymousId,
			identity: { ...traits, distinctId },
		});
	}
}
export function createAnalyticsServer(
	options: AnalyticsServerOptions,
): AnalyticsServer {
	return new AnalyticsServer(options);
}
