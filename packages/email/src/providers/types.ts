import type { EmailPurpose } from "@meetploy/db";

export interface OutgoingEmail {
	/** RFC 5322 From header, display name already encoded. */
	from: string;
	to: string;
	replyTo?: string;
	subject: string;
	html: string;
	text: string;
	purpose: EmailPurpose;
	/** Provider tenant isolating the organization's reputation. */
	tenant: string | null;
	tags: Record<string, string>;
}

export interface DomainIdentity {
	/** Easy DKIM tokens; empty when the provider signs nothing itself. */
	dkimTokens: string[];
	mailFromDomain: string | null;
}

export type DomainCheckState = "pending" | "success" | "failed";

export interface DomainIdentityStatus {
	verified: boolean;
	dkim: DomainCheckState;
	mailFrom: DomainCheckState | null;
	error: string | null;
}

export interface EmailProvider {
	readonly name: string;
	/** Whether domains need DNS records the provider verifies. */
	readonly verifiesDomains: boolean;
	send: (email: OutgoingEmail) => Promise<{ messageId: string }>;
	ensureTenant: (tenant: string) => Promise<void>;
	createDomainIdentity: (
		domain: string,
		options: { tenant: string | null; mailFromDomain: string },
	) => Promise<DomainIdentity>;
	getDomainIdentityStatus: (domain: string) => Promise<DomainIdentityStatus>;
	deleteDomainIdentity: (domain: string) => Promise<void>;
}
