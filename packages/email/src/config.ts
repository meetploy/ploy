import { EmailPurpose } from "@meetploy/db";

export type EmailProviderName = "ses" | "smtp" | "log";

/** SES SendBounce only accepts messages received within the preceding 24h. */
export const SES_BOUNCE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** The stored copy of a received email expires after this many days. */
export const EMAIL_INBOUND_OBJECT_DAYS = 14;

const PROVIDERS: readonly EmailProviderName[] = ["ses", "smtp", "log"];

/** Which provider sends mail. `log` (the default) only logs messages. */
export function emailProviderName(): EmailProviderName {
	const raw = process.env.EMAIL_PROVIDER ?? "log";
	return (PROVIDERS as readonly string[]).includes(raw)
		? (raw as EmailProviderName)
		: "log";
}

/** Parent domain of every organization's default sending subdomain. */
export function platformEmailDomain(): string {
	return (process.env.EMAIL_PLATFORM_DOMAIN ?? "ploy.email").toLowerCase();
}

/** Verified platform identity used as the From header of native DSNs. */
export function getDeliveryFailureSender(): string {
	return `mailer-daemon@${platformEmailDomain()}`;
}

/**
 * Shared domain of the projects' receive-only inbox addresses
 * (`<random>@in.ploy.email`). Nothing sends from it, so it needs no approval.
 */
export function inboxEmailDomain(): string {
	return (
		process.env.EMAIL_INBOX_DOMAIN ?? `in.${platformEmailDomain()}`
	).toLowerCase();
}

/**
 * Whether the organization may add receive-only domains. Closed unless
 * EMAIL_RECEIVE_ONLY_ORGANIZATIONS, a comma-separated list, names its exact id.
 * No value opens it for everyone. Domains added before stay receive-only.
 */
export function canAddReceiveOnlyDomains(organizationId: string): boolean {
	return (process.env.EMAIL_RECEIVE_ONLY_ORGANIZATIONS ?? "")
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean)
		.includes(organizationId);
}

export function sesRegion(): string {
	return process.env.EMAIL_AWS_REGION ?? "us-east-1";
}

/**
 * AWS account that owns the SES resources, read from the role ARN when Ploy
 * federates into AWS. Needed to build resource ARNs for tenant associations.
 */
export function sesAccountId(): string | null {
	const fromRole = process.env.EMAIL_AWS_ROLE_ARN?.split(":")[4];
	return fromRole || process.env.EMAIL_AWS_ACCOUNT_ID || null;
}

export function configurationSetName(purpose: EmailPurpose): string {
	return purpose === EmailPurpose.AUTH
		? (process.env.EMAIL_CONFIGURATION_SET_AUTH ?? "ploy-auth")
		: (process.env.EMAIL_CONFIGURATION_SET_WORKER ?? "ploy-worker");
}

export function configurationSetNames(): string[] {
	return Object.values(EmailPurpose).map(configurationSetName);
}

/** SNS topic SES publishes delivery events to; other topics are rejected. */
export function eventsTopicArn(): string | null {
	return process.env.EMAIL_SNS_TOPIC_ARN || null;
}

/** SNS topic SES publishes received mail to; other topics are rejected. */
export function inboundTopicArn(): string | null {
	return process.env.EMAIL_INBOUND_SNS_TOPIC_ARN || null;
}

/** S3 bucket SES stores received mail in, under `inbound/`. */
export function inboundBucket(): string | null {
	return process.env.EMAIL_INBOUND_BUCKET || null;
}

/** Cloud DNS zone holding the platform domain's records, e.g. `ploy-email`. */
export function platformDnsZone(): { project: string; zone: string } | null {
	const zone = process.env.EMAIL_DNS_ZONE;
	const project = process.env.GOOGLE_CLOUD_PROJECT;
	return zone && project ? { project, zone } : null;
}
