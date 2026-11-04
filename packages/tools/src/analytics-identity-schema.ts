import { createHmac } from "node:crypto";

import { z } from "zod";

const identifier = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.regex(/^[^\p{Cc}]+$/u);
export const analyticsIdentitySchema = z
	.object({
		distinctId: identifier,
		email: z.string().trim().toLowerCase().pipe(z.email().max(254)).optional(),
		organizationId: identifier.optional(),
	})
	.strict();
export type AnalyticsIdentity = z.infer<typeof analyticsIdentitySchema>;
export interface IdentityConfig {
	projectId: string;
	pseudonymSecret: string;
	retentionDays: number;
	identifiedUsersEnabled?: boolean;
	correlationEnabled?: boolean;
	enabled?: boolean;
}
export function analyticsPseudonym(
	config: Pick<IdentityConfig, "projectId" | "pseudonymSecret">,
	value: string,
): string {
	return createHmac("sha256", config.pseudonymSecret)
		.update(config.projectId)
		.update("\0")
		.update(value)
		.digest("hex");
}
/**
 * Profile lookups use a key derived for identity only, so no anonymousId can
 * ever hash to a person, email or organization lookup value.
 */
export function identityLookup(
	config: Pick<IdentityConfig, "projectId" | "pseudonymSecret">,
	kind: "person" | "email" | "organization",
	value: string,
): string {
	const key = createHmac("sha256", config.pseudonymSecret)
		.update("ploy-analytics-identity:v1")
		.digest();
	return createHmac("sha256", key)
		.update(config.projectId)
		.update("\0")
		.update(kind)
		.update("\0")
		.update(kind === "email" ? value.trim().toLowerCase() : value.trim())
		.digest("hex");
}
