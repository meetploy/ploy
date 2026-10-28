/**
 * A message sent with `env.EMAIL.send()`.
 */
export interface EmailSendOptions {
	/**
	 * Sender, `hello@acme.com` or `Acme <hello@acme.com>`. Defaults to
	 * `email.from` in ploy.yaml. Must be on a verified domain of the
	 * organization and allowed by `email.allowed_from`.
	 */
	from?: string;
	/** One or more recipients. To, cc and bcc together hold at most 50. */
	to: string | string[];
	cc?: string | string[];
	bcc?: string | string[];
	replyTo?: string;
	subject: string;
	/** HTML body. Pass `html`, `text` or both. */
	html?: string;
	/** Plain-text body. Pass `html`, `text` or both. */
	text?: string;
	/**
	 * Extra headers: `In-Reply-To`, `References`, `List-Id`,
	 * `List-Unsubscribe`, `List-Unsubscribe-Post` and custom `X-*` headers.
	 */
	headers?: Record<string, string>;
}

export interface EmailSendResult {
	/** Ploy message ID of the email. */
	id: string;
}

/** Why Ploy refused or failed to send an email. */
export type EmailErrorCode =
	| "invalid_request"
	| "invalid_sender"
	| "sender_not_allowed"
	| "invalid_recipient"
	| "too_many_recipients"
	| "access_not_approved"
	| "domain_not_verified"
	| "recipient_suppressed"
	| "quota_exceeded"
	| "recipient_rate_limited"
	| "email_not_configured"
	| "send_failed";

/** Thrown by `env.EMAIL.send()`. */
export interface EmailError extends Error {
	name: "EmailError";
	code: EmailErrorCode;
}

/**
 * Ploy Email binding, configured with `email.binding` in ploy.yaml.
 */
export interface EmailBinding {
	/**
	 * Sends an email to all of its recipients, or to none when any of them is
	 * refused.
	 * @throws {EmailError} when the email is refused, with a stable `code`.
	 */
	send: (message: EmailSendOptions) => Promise<EmailSendResult>;
}
