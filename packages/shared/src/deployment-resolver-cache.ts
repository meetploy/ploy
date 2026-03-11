import { constructPloyUrls } from "./url-validation.js";

function getHostname(url: string): string {
	return new URL(url).hostname.toLowerCase();
}

export function getDeploymentResolverCacheKeys(
	baseDeploymentUrl: string,
	commitSha: string,
	branch: string,
	customDomains: string[] = [],
	customDomainSuffix = process.env.CUSTOM_DOMAIN ?? "ploy.localtest.me",
): string[] {
	const keys = new Set<string>();

	for (const customDomain of [null, ...customDomains]) {
		const urls = constructPloyUrls(
			baseDeploymentUrl,
			commitSha,
			branch,
			customDomainSuffix,
			customDomain,
		);

		for (const url of [urls.shaUrl, urls.branchUrl, urls.liveUrl, urls.url]) {
			keys.add(`deployment-resolver:${getHostname(url)}`);
		}
	}

	return [...keys];
}
