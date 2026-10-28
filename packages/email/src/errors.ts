export type EmailErrorCode =
	| "access_not_approved"
	| "invalid_sender"
	| "domain_not_verified"
	| "invalid_recipient"
	| "recipient_suppressed"
	| "quota_exceeded"
	| "recipient_rate_limited"
	| "invalid_domain"
	| "domain_taken"
	| "send_failed"
	| "provider_error";

const STATUS: Record<EmailErrorCode, number> = {
	access_not_approved: 403,
	invalid_sender: 400,
	domain_not_verified: 400,
	invalid_recipient: 400,
	recipient_suppressed: 422,
	quota_exceeded: 429,
	recipient_rate_limited: 429,
	invalid_domain: 400,
	domain_taken: 409,
	send_failed: 502,
	provider_error: 502,
};

export class EmailError extends Error {
	public readonly code: EmailErrorCode;
	public readonly status: number;

	public constructor(code: EmailErrorCode, message: string) {
		super(message);
		this.name = "EmailError";
		this.code = code;
		this.status = STATUS[code];
	}
}
