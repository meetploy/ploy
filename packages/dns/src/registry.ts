import { DnsProvider as DnsProviderKind } from "@meetploy/db";

import { googleCloudDnsProvider } from "./providers/google-cloud-dns.js";
import { selfHostedProvider } from "./providers/self-hosted.js";

import type { DnsProvider, DnsProviderId } from "./types.js";

const PROVIDERS: Record<DnsProviderId, DnsProvider> = {
	[DnsProviderKind.SELF_HOSTED]: selfHostedProvider,
	[DnsProviderKind.GOOGLE_CLOUD_DNS]: googleCloudDnsProvider,
};

/**
 * The provider new Ploy-managed domains are provisioned with. Existing domains
 * keep the provider stored on their row, so flipping this never touches a zone
 * that another provider created.
 */
export function platformDnsProviderId(): DnsProviderId {
	const configured = process.env.DNS_PROVIDER;
	if (!configured) {
		return DnsProviderKind.SELF_HOSTED;
	}

	if (!(configured in PROVIDERS)) {
		throw new Error(
			`Unknown DNS_PROVIDER "${configured}". Expected one of: ${Object.keys(
				PROVIDERS,
			).join(", ")}`,
		);
	}

	return configured as DnsProviderId;
}

export function getDnsProvider(id?: DnsProviderId | null): DnsProvider {
	return PROVIDERS[id ?? platformDnsProviderId()];
}
