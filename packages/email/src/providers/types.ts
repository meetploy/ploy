import type { EmailPurpose } from "@meetploy/db";

export interface OutgoingEmail {
	/** RFC 5322 From header, display name already encoded. */
	from: string;
	/** Bare addresses, at least one. */
	to: string[];
	cc: string[];
	bcc: string[];
	replyTo?: string;
	subject: string;
	/** Either body may be empty, never both. */
	html: string;
	text: string;
	/** Extra headers, already checked against the allowlist. */
	headers?: Record<string, string>;
	purpose: EmailPurpose;
	/** Provider tenant isolating the organization's reputation. */
	tenant: string | null;
	tags: Record<string, string>;
	/** Durable notifications must not be resent by implicit provider retries. */
	disableRetries?: boolean;
}

export interface OutgoingRawEmail {
	/** Envelope sender. */
	from: string;
	/** Envelope recipients. */
	to: string[];
	/** The complete MIME message. */
	raw: Uint8Array;
	purpose: EmailPurpose;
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

export interface ProviderSendResult {
	/** The provider's ID of the message, e.g. the SES message ID. */
	messageId: string;
	/**
	 * The Message-ID header recipients see, `<…>`. Replies quote it in
	 * In-Reply-To and References.
	 */
	headerMessageId: string;
}

/** Native DSN only: the provider routes to the original envelope sender. */
export interface SendBounceInput {
	/** SES receiver message ID, never the sender's RFC Message-ID header. */
	originalMessageId: string;
	/** Failed original recipient, taken from the stored inbound row. */
	recipient: string;
	/** Verified platform identity for the DSN's From header. */
	bounceSender: string;
	reason: "mailbox_missing" | "delivery_failed";
}

/** An entry of the provider's own list of addresses it refuses to deliver to. */
export interface ProviderSuppression {
	reason: "bounce" | "complaint";
	/** The provider's ID of the message that put the address on the list. */
	messageId: string | null;
}

export interface EmailProvider {
	readonly name: string;
	/** Whether domains need DNS records the provider verifies. */
	readonly verifiesDomains: boolean;
	send: (email: OutgoingEmail) => Promise<ProviderSendResult>;
	sendRaw: (email: OutgoingRawEmail) => Promise<ProviderSendResult>;
	/** Absent when native DSNs are unsupported; never substitute a normal email. */
	sendBounce?: (input: SendBounceInput) => Promise<{ messageId: string }>;
	ensureTenant: (tenant: string) => Promise<void>;
	createDomainIdentity: (
		domain: string,
		options: { tenant: string | null; mailFromDomain: string },
	) => Promise<DomainIdentity>;
	getDomainIdentityStatus: (domain: string) => Promise<DomainIdentityStatus>;
	/** `tenant` is the one the identity was created with. */
	deleteDomainIdentity: (
		domain: string,
		options: { tenant: string | null },
	) => Promise<void>;
	/** The address's entry on the provider's suppression list, if it has one. */
	getSuppression: (email: string) => Promise<ProviderSuppression | null>;
	/** Takes the address off the list; one that is not on it is not an error. */
	removeSuppression: (email: string) => Promise<void>;
}
