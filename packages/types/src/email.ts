import type { ExecutionContext } from "./ploy.js";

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
	/**
	 * The email's Message-ID header, e.g. `<…@email.amazonses.com>`. A reply
	 * to it carries this value in its `In-Reply-To` and `References` headers.
	 */
	messageId: string;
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

/** A reply to a received email, sent from the address it was received at. */
export interface EmailReplyOptions {
	/** Defaults to `Re: ` plus the original subject. */
	subject?: string;
	/** Plain-text body. Pass `text`, `html` or both. */
	text?: string;
	/** HTML body. */
	html?: string;
}

/** Options for forwarding a received email. */
export interface EmailForwardOptions {
	/**
	 * Lets `rcptTo` answer as the address the email was received at. Reply-To
	 * becomes a private address on the receiving domain; replies from `rcptTo`
	 * to it are sent on to the original sender, from the receiving address and
	 * in the same thread, without revealing `rcptTo`. The address works for
	 * 30 days after its last use.
	 */
	relayReplies?: boolean;
	/**
	 * Starts the subject with the original sender, e.g.
	 * `[Jane Doe <jane@example.com>] Where is my order?`, so it shows in mail
	 * apps that hide the From name. It names the address replies go to. With
	 * `relayReplies`, the tag is removed from relayed replies, so the original
	 * sender never sees it.
	 */
	subjectTag?: boolean;
}

/**
 * An email received at an address in `email.receive` or the `email.inbox`
 * address, passed to the worker's `email()` handler.
 */
export interface PloyEmailMessage {
	/** Envelope sender (SMTP MAIL FROM). */
	readonly from: string;
	/** The address the email was received at. */
	readonly to: string;
	/** Headers of the message, e.g. `message.headers.get("subject")`. */
	readonly headers: Headers;
	/** The full message in MIME format. */
	readonly raw: ReadableStream<Uint8Array>;
	/** Size of the raw message in bytes. */
	readonly rawSize: number;
	/**
	 * Marks the email as rejected. It is recorded as rejected in the
	 * dashboard; the sender is not notified.
	 */
	setReject: (reason: string) => void;
	/**
	 * Forwards the email to `rcptTo`. It is sent from the address it was
	 * received at, with the original sender as Reply-To. Optional extra
	 * headers follow the same rules as `send()`.
	 */
	forward: (
		rcptTo: string,
		headers?: Headers | Record<string, string>,
		options?: EmailForwardOptions,
	) => Promise<void>;
	/** Replies to the sender from the address the email was received at. */
	reply: (options: EmailReplyOptions) => Promise<EmailSendResult>;
}

/**
 * The email handler function signature for received email.
 */
export type EmailHandler<TEnv = unknown> = (
	message: PloyEmailMessage,
	env: TEnv,
	ctx: ExecutionContext,
) => void | Promise<void>;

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
