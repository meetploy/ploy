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
	| "provider_error"
	| "invalid_request"
	| "sender_not_allowed"
	| "too_many_recipients"
	| "invalid_route"
	| "route_conflict"
	| "not_blocked"
	| "lift_not_allowed"
	| "lift_not_yet"
	| "lift_limit_reached"
	| "lift_failed";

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
	invalid_request: 400,
	sender_not_allowed: 403,
	too_many_recipients: 400,
	invalid_route: 400,
	route_conflict: 409,
	not_blocked: 404,
	lift_not_allowed: 403,
	lift_not_yet: 409,
	lift_limit_reached: 429,
	lift_failed: 502,
};

export class EmailError extends Error {
	public readonly code: EmailErrorCode;
	public readonly status: number;
	/** When the refused action becomes possible, if waiting helps. */
	public readonly availableAt?: Date;

	public constructor(
		code: EmailErrorCode,
		message: string,
		availableAt?: Date,
	) {
		super(message);
		this.name = "EmailError";
		this.code = code;
		this.status = STATUS[code];
		this.availableAt = availableAt;
	}
}
