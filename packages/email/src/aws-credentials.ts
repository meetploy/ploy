import { fromWebToken } from "@aws-sdk/credential-providers";

import { sesRegion } from "@/config.js";

import type { AwsCredentialIdentityProvider } from "@aws-sdk/types";

const METADATA_IDENTITY_URL =
	"http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const TOKEN_AUDIENCE = "sts.amazonaws.com";

/**
 * Google-signed ID token for the pod's service account, from the GKE metadata
 * server. AWS trusts `accounts.google.com` tokens whose `azp` is one of Ploy's
 * service accounts, so no AWS keys are stored anywhere.
 */
async function googleIdToken(): Promise<string> {
	const url = `${METADATA_IDENTITY_URL}?audience=${TOKEN_AUDIENCE}&format=full`;
	const response = await fetch(url, {
		headers: { "Metadata-Flavor": "Google" },
	});
	if (!response.ok) {
		throw new Error(
			`Could not fetch a Google ID token for AWS federation (${response.status})`,
		);
	}
	return await response.text();
}

/**
 * Credentials for SES. With `EMAIL_AWS_ROLE_ARN` set, Ploy assumes that role
 * with the pod's Google identity; otherwise the SDK's default chain applies
 * (environment keys, a profile, or an instance role).
 */
export function sesCredentials(): AwsCredentialIdentityProvider | undefined {
	const roleArn = process.env.EMAIL_AWS_ROLE_ARN;
	if (!roleArn) {
		return undefined;
	}

	return async () =>
		await fromWebToken({
			roleArn,
			webIdentityToken: await googleIdToken(),
			roleSessionName: "ploy-email",
			clientConfig: { region: sesRegion() },
		})();
}
