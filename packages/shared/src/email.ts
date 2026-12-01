// Email address parsing and the validation shared by Ploy Email's send path
// in production (internal service) and in `ploy dev` (emulator).

const LOCAL_PART =
	/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const DOMAIN =
	/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export interface Mailbox {
	name: string | null;
	localPart: string;
	domain: string;
	address: string;
}

export function normalizeDomain(value: string): string | null {
	const domain = value.trim().toLowerCase().replace(/\.$/, "");
	return DOMAIN.test(domain) ? domain : null;
}

/** Parses `local@domain` or `Display Name <local@domain>`. */
export function parseMailbox(value: string): Mailbox | null {
	const trimmed = value.trim();
	const angled = /^(.*)<([^<>]+)>$/.exec(trimmed);
	const rawName = angled ? angled[1].trim().replace(/^"(.*)"$/, "$1") : "";
	const address = (angled ? angled[2] : trimmed).trim();

	const at = address.lastIndexOf("@");
	if (at <= 0 || /[\r\n]/.test(trimmed)) {
		return null;
	}
	const localPart = address.slice(0, at);
	const domain = normalizeDomain(address.slice(at + 1));
	if (!domain || localPart.length > 64 || !LOCAL_PART.test(localPart)) {
		return null;
	}

	return {
		name: rawName || null,
		localPart,
		domain,
		address: `${localPart}@${domain}`,
	};
}

/**
 * Normalizes an address pattern: an exact address (`support@acme.com`) or a
 * whole domain (`*@acme.com`). Returns null when the pattern is invalid.
 */
export function normalizeEmailPattern(pattern: string): string | null {
	if (typeof pattern !== "string") {
		return null;
	}
	const trimmed = pattern.trim().toLowerCase();
	if (trimmed.startsWith("*@")) {
		const domain = normalizeDomain(trimmed.slice(2));
		return domain ? `*@${domain}` : null;
	}
	// `*` is legal in a local part, but outside `*@domain` it reads as a glob
	// that would never match.
	if (trimmed.includes("*")) {
		return null;
	}
	const mailbox = parseMailbox(trimmed);
	return mailbox && mailbox.address === trimmed ? mailbox.address : null;
}

export function isWildcardEmailPattern(pattern: string): boolean {
	return pattern.startsWith("*@");
}

/** Domain an address pattern covers. */
export function emailPatternDomain(pattern: string): string {
	return pattern.slice(pattern.lastIndexOf("@") + 1).toLowerCase();
}

/**
 * The address without its `+tag`: `support+order-42@acme.com` is delivered
 * like `support@acme.com`, so workers can tag a conversation into the
 * address they send from and see it again on the reply.
 */
export function untaggedEmailAddress(address: string): string {
	const normalized = address.trim().toLowerCase();
	const at = normalized.lastIndexOf("@");
	const plus = normalized.indexOf("+");
	return plus > 0 && plus < at
		? normalized.slice(0, plus) + normalized.slice(at)
		: normalized;
}

/**
 * The tag `forward()` with `subjectTag` puts in front of the subject, so the
 * sender shows even where a mail app hides the From name:
 * `[Jane Doe <jane@example.com>]` or `[jane@example.com]`.
 */
export function emailSubjectTag(mailbox: Mailbox): string {
	const name = mailbox.name
		?.replace(/[\r\n[\]<>"]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return `[${name ? `${name} <${mailbox.address}>` : mailbox.address}]`;
}

/** `subject` with the tag of `mailbox` in front. */
export function tagEmailSubject(subject: string, mailbox: Mailbox): string {
	return `${emailSubjectTag(mailbox)} ${subject.trim()}`.trim();
}

/**
 * Removes the tag of `address` from a reply's subject, whatever name it
 * carries: `Re: [Jane <jane@example.com>] Hi` becomes `Re: Hi`.
 */
export function removeEmailSubjectTag(
	subject: string,
	address: string,
): string {
	const escaped = address.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const tag = new RegExp(
		`\\[(?:[^[\\]<>]*<${escaped}>|${escaped})\\]\\s*`,
		"i",
	);
	return subject.replace(tag, "").trim();
}

/**
 * Whether `address` (a bare address) matches a normalized pattern. An exact
 * pattern also matches the address with a `+tag`.
 */
export function emailPatternMatches(pattern: string, address: string): boolean {
	const normalized = address.trim().toLowerCase();
	if (isWildcardEmailPattern(pattern)) {
		return normalized.endsWith(`@${pattern.slice(2)}`);
	}
	return normalized === pattern || untaggedEmailAddress(normalized) === pattern;
}

/**
 * The route responsible for `address`: the exact address beats the address
 * without its `+tag`, which beats a domain wildcard.
 */
export function matchEmailRoute<T extends { pattern: string }>(
	routes: readonly T[],
	address: string,
): T | null {
	const normalized = address.trim().toLowerCase();
	const untagged = untaggedEmailAddress(normalized);
	const exact = (candidate: string) =>
		routes.find(
			(route) =>
				!isWildcardEmailPattern(route.pattern) && route.pattern === candidate,
		);
	return (
		exact(normalized) ??
		exact(untagged) ??
		routes.find(
			(route) =>
				isWildcardEmailPattern(route.pattern) &&
				emailPatternMatches(route.pattern, normalized),
		) ??
		null
	);
}

/** Recipients (to + cc + bcc) one worker email may have. */
export const MAX_WORKER_EMAIL_RECIPIENTS = 50;
/** Largest raw message a worker may forward. */
export const MAX_FORWARD_EMAIL_BYTES = 10 * 1024 * 1024;
/** Redeliveries of one failed received email an organization may request. */
export const EMAIL_INBOUND_MANUAL_RETRIES = 3;
const MAX_SUBJECT_LENGTH = 998;
const MAX_BODY_LENGTH = 5 * 1024 * 1024;
const MAX_CUSTOM_HEADERS = 20;

const ALLOWED_HEADERS = new Set([
	"in-reply-to",
	"references",
	"list-id",
	"list-unsubscribe",
	"list-unsubscribe-post",
]);

/**
 * Headers worker code may set: threading and list headers plus custom `X-`
 * headers. Everything that identifies the sender or routes the message is
 * set by Ploy.
 */
export function isAllowedEmailHeader(name: string): boolean {
	const lower = name.toLowerCase();
	if (ALLOWED_HEADERS.has(lower)) {
		return true;
	}
	return (
		/^x-[a-z0-9-]+$/.test(lower) &&
		!lower.startsWith("x-ploy-") &&
		!lower.startsWith("x-ses-")
	);
}

export type WorkerEmailErrorCode =
	| "invalid_request"
	| "invalid_sender"
	| "sender_not_allowed"
	| "invalid_recipient"
	| "too_many_recipients";

/** A worker email request that was refused before anything was sent. */
export class WorkerEmailError extends Error {
	public readonly code: WorkerEmailErrorCode;

	public constructor(code: WorkerEmailErrorCode, message: string) {
		super(message);
		this.name = "EmailError";
		this.code = code;
	}
}

/** Who a project may send as, from its ploy.yaml `email` section. */
export interface WorkerEmailSenderPolicy {
	/** `email.from`: the default sender. */
	defaultFrom: string | null;
	/** `email.allowed_from`; empty allows any address of a verified domain. */
	allowedFrom: readonly string[];
	/** `email.receive`: addresses the project receives at may also send. */
	receive: readonly string[];
}

export interface WorkerEmail {
	from: Mailbox;
	to: string[];
	cc: string[];
	bcc: string[];
	replyTo: Mailbox | null;
	subject: string;
	html: string;
	text: string;
	headers: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(
	input: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = input[key];
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== "string") {
		throw new WorkerEmailError("invalid_request", `'${key}' must be a string.`);
	}
	return value;
}

function recipients(input: Record<string, unknown>, key: string): string[] {
	const value = input[key];
	if (value === undefined || value === null) {
		return [];
	}
	const list = Array.isArray(value) ? value : [value];
	return list.map((entry) => {
		const mailbox = typeof entry === "string" ? parseMailbox(entry) : null;
		if (!mailbox) {
			throw new WorkerEmailError(
				"invalid_recipient",
				`'${key}' contains an invalid address: ${String(entry)}`,
			);
		}
		return mailbox.address.toLowerCase();
	});
}

/** Whether the sender policy lets the project send as `address`. */
export function isSenderAllowed(
	policy: WorkerEmailSenderPolicy,
	address: string,
): boolean {
	if (policy.allowedFrom.length === 0) {
		return true;
	}
	const defaultFrom = policy.defaultFrom
		? parseMailbox(policy.defaultFrom)
		: null;
	const patterns = [
		...policy.allowedFrom,
		...policy.receive,
		...(defaultFrom ? [defaultFrom.address.toLowerCase()] : []),
	]
		.map(normalizeEmailPattern)
		.filter((pattern): pattern is string => pattern !== null);
	return patterns.some((pattern) => emailPatternMatches(pattern, address));
}

/**
 * Validates what worker code passed to `env.EMAIL.send()`. Throws a
 * {@link WorkerEmailError} with a stable code for anything Ploy refuses.
 */
export function parseWorkerEmail(
	input: unknown,
	policy: WorkerEmailSenderPolicy,
): WorkerEmail {
	if (!isRecord(input)) {
		throw new WorkerEmailError(
			"invalid_request",
			"send() expects a message object.",
		);
	}

	const rawFrom = optionalString(input, "from") ?? policy.defaultFrom;
	if (!rawFrom) {
		throw new WorkerEmailError(
			"invalid_sender",
			"No sender: pass `from` or set `email.from` in ploy.yaml.",
		);
	}
	const from = parseMailbox(rawFrom);
	if (!from) {
		throw new WorkerEmailError(
			"invalid_sender",
			`The sender address is invalid: ${rawFrom}`,
		);
	}
	if (!isSenderAllowed(policy, from.address)) {
		throw new WorkerEmailError(
			"sender_not_allowed",
			`${from.address} is not allowed by email.allowed_from in ploy.yaml.`,
		);
	}

	const to = recipients(input, "to");
	const cc = recipients(input, "cc");
	const bcc = recipients(input, "bcc");
	if (to.length === 0) {
		throw new WorkerEmailError(
			"invalid_recipient",
			"At least one `to` recipient is required.",
		);
	}
	if (to.length + cc.length + bcc.length > MAX_WORKER_EMAIL_RECIPIENTS) {
		throw new WorkerEmailError(
			"too_many_recipients",
			`An email may have at most ${MAX_WORKER_EMAIL_RECIPIENTS} recipients.`,
		);
	}

	const rawReplyTo = optionalString(input, "replyTo");
	const replyTo = rawReplyTo ? parseMailbox(rawReplyTo) : null;
	if (rawReplyTo && !replyTo) {
		throw new WorkerEmailError(
			"invalid_request",
			`The reply-to address is invalid: ${rawReplyTo}`,
		);
	}

	const subject = optionalString(input, "subject") ?? "";
	if (!subject.trim() || subject.length > MAX_SUBJECT_LENGTH) {
		throw new WorkerEmailError(
			"invalid_request",
			`A subject of 1–${MAX_SUBJECT_LENGTH} characters is required.`,
		);
	}
	if (/[\r\n]/.test(subject)) {
		throw new WorkerEmailError(
			"invalid_request",
			"The subject must not contain line breaks.",
		);
	}

	const html = optionalString(input, "html") ?? "";
	const text = optionalString(input, "text") ?? "";
	if (!html && !text) {
		throw new WorkerEmailError(
			"invalid_request",
			"Pass `text`, `html` or both.",
		);
	}
	if (html.length > MAX_BODY_LENGTH || text.length > MAX_BODY_LENGTH) {
		throw new WorkerEmailError(
			"invalid_request",
			"The message body is too large.",
		);
	}

	return {
		from,
		to,
		cc,
		bcc,
		replyTo,
		subject,
		html,
		text,
		headers: parseEmailHeaders(input.headers),
	};
}

/** Validates custom headers against {@link isAllowedEmailHeader}. */
export function parseEmailHeaders(value: unknown): Record<string, string> {
	if (value === undefined || value === null) {
		return {};
	}
	if (!isRecord(value)) {
		throw new WorkerEmailError(
			"invalid_request",
			"`headers` must be an object of header names to values.",
		);
	}
	const entries = Object.entries(value);
	if (entries.length > MAX_CUSTOM_HEADERS) {
		throw new WorkerEmailError(
			"invalid_request",
			`At most ${MAX_CUSTOM_HEADERS} custom headers are allowed.`,
		);
	}
	const headers: Record<string, string> = {};
	for (const [name, headerValue] of entries) {
		if (!isAllowedEmailHeader(name)) {
			throw new WorkerEmailError(
				"invalid_request",
				`The header ${name} cannot be set. Allowed: In-Reply-To, References, List-Id, List-Unsubscribe, List-Unsubscribe-Post and X-* headers.`,
			);
		}
		if (
			typeof headerValue !== "string" ||
			/[\r\n]/.test(headerValue) ||
			headerValue.length > MAX_SUBJECT_LENGTH
		) {
			throw new WorkerEmailError(
				"invalid_request",
				`The value of header ${name} must be a single line of text.`,
			);
		}
		headers[name] = headerValue;
	}
	return headers;
}
