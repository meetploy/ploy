/**
 * Headers that send a reply, a reply-all or a read receipt somewhere other
 * than Reply-To. A relayed forward drops them.
 */
const REPLY_STEERING_HEADERS = new Set([
	"to",
	"cc",
	"mail-followup-to",
	"mail-reply-to",
	"disposition-notification-to",
	"return-receipt-to",
]);

/** Headers of a relayed reply taken from the replier's message. */
const RELAYED_REPLY_HEADERS = new Set([
	"subject",
	"date",
	"mime-version",
	"content-type",
	"content-transfer-encoding",
	"content-language",
]);
/**
 * Headers a forwarded message must not keep: they identify the original
 * sender or the original hop, and would break or spoof authentication when
 * the message leaves through Ploy.
 */
const FORWARD_REMOVED_HEADERS = new Set([
	"from",
	"sender",
	"reply-to",
	"return-path",
	"bcc",
	"received",
	"received-spf",
	"authentication-results",
	"dkim-signature",
	"domainkey-signature",
	"arc-seal",
	"arc-message-signature",
	"arc-authentication-results",
	"delivered-to",
]);

function isRemovedHeader(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		FORWARD_REMOVED_HEADERS.has(lower) ||
		lower.startsWith("x-ses-") ||
		lower.startsWith("x-ploy-")
	);
}

/** Splits a raw message into its header block and body (with separator). */
export function splitMessage(raw: Uint8Array): {
	header: string;
	body: Uint8Array;
} {
	// Latin-1 maps every byte to one character, so offsets stay byte offsets.
	const text = Buffer.from(raw).toString("latin1");
	const match = /\r?\n\r?\n/.exec(text);
	if (!match) {
		return { header: text, body: new Uint8Array() };
	}
	return {
		header: text.slice(0, match.index),
		body: raw.subarray(match.index),
	};
}

/** Header fields of a block, each with its folded continuation lines. */
function headerFields(header: string): { name: string; lines: string }[] {
	const fields: { name: string; lines: string }[] = [];
	for (const line of header.split(/\r?\n/)) {
		const last = fields.at(-1);
		if (/^[ \t]/.test(line) && last) {
			last.lines += `\r\n${line}`;
			continue;
		}
		const colon = line.indexOf(":");
		if (colon <= 0) {
			continue;
		}
		fields.push({ name: line.slice(0, colon).trim(), lines: line });
	}
	return fields;
}

/**
 * Rewrites a received message for forwarding: identity and trace headers are
 * removed, then `From`, `Reply-To` and any extra headers are prepended. The
 * body is kept byte for byte.
 */
export function rewriteForwardedMessage(
	raw: Uint8Array,
	options: {
		from: string;
		replyTo: string | null;
		/**
		 * Replaces To and drops Cc and the headers that steer replies elsewhere,
		 * so neither Reply nor Reply All can bypass `replyTo`.
		 */
		to?: string;
		headers?: Record<string, string>;
	},
): Uint8Array {
	const { header, body } = splitMessage(raw);
	const kept = headerFields(header).filter(
		(field) =>
			!isRemovedHeader(field.name) &&
			!(
				options.to !== undefined &&
				REPLY_STEERING_HEADERS.has(field.name.toLowerCase())
			),
	);
	const added = [
		`From: ${options.from}`,
		...(options.replyTo ? [`Reply-To: ${options.replyTo}`] : []),
		...(options.to !== undefined ? [`To: ${options.to}`] : []),
		...Object.entries(options.headers ?? {}).map(
			([name, value]) => `${name}: ${value}`,
		),
	];
	const newHeader = [...added, ...kept.map((field) => field.lines)].join(
		"\r\n",
	);
	return Buffer.concat([
		Buffer.from(newHeader, "latin1"),
		body.byteLength > 0 ? body : Buffer.from("\r\n\r\n"),
	]);
}

/** The value of the first header field called `name`, unfolded. */
export function messageHeader(raw: Uint8Array, name: string): string | null {
	const field = headerFields(splitMessage(raw).header).find(
		(candidate) => candidate.name.toLowerCase() === name.toLowerCase(),
	);
	if (!field) {
		return null;
	}
	return field.lines
		.slice(field.lines.indexOf(":") + 1)
		.replace(/\r\n[ \t]+/g, " ")
		.trim();
}

/** Message-IDs a References header may hold; older ones are dropped. */
const MAX_REFERENCES = 20;

/** The Message-IDs (`<…>`) in a header value, in order. */
export function messageIds(value: string | null): string[] {
	return value?.match(/<[^<>\s]+>/g) ?? [];
}

/**
 * The References of a reply to `raw`: its own References plus its Message-ID,
 * without repeats, the newest {@link MAX_REFERENCES} kept.
 */
export function replyReferences(
	raw: Uint8Array,
	messageId: string | null,
): string[] {
	const ids = [
		...messageIds(messageHeader(raw, "references")),
		...messageIds(messageId),
	];
	return [...new Set(ids)].slice(-MAX_REFERENCES);
}

/**
 * Whether a message was sent automatically (an out-of-office reply, a list or
 * bulk mail) and must not be relayed (RFC 3834).
 */
export function isAutomaticMessage(raw: Uint8Array): boolean {
	const autoSubmitted = messageHeader(raw, "auto-submitted")?.toLowerCase();
	if (autoSubmitted && autoSubmitted !== "no") {
		return true;
	}
	const precedence = messageHeader(raw, "precedence")?.toLowerCase();
	if (
		precedence &&
		["bulk", "junk", "list", "auto_reply"].includes(precedence)
	) {
		return true;
	}
	return (
		messageHeader(raw, "x-autoreply") !== null ||
		messageHeader(raw, "x-autorespond") !== null
	);
}

/**
 * Rebuilds a reply for relaying: only its subject, date and MIME headers are
 * kept, so nothing identifies the replier, and From, To and the threading
 * headers are set. The body is kept byte for byte.
 */
export function buildRelayedReply(
	raw: Uint8Array,
	options: {
		from: string;
		to: string;
		inReplyTo: string | null;
		references: string[];
	},
): Uint8Array {
	const { header, body } = splitMessage(raw);
	const kept = headerFields(header).filter((field) =>
		RELAYED_REPLY_HEADERS.has(field.name.toLowerCase()),
	);
	const added = [
		`From: ${options.from}`,
		`To: ${options.to}`,
		...(options.inReplyTo ? [`In-Reply-To: ${options.inReplyTo}`] : []),
		...(options.references.length > 0
			? [`References: ${options.references.join("\r\n ")}`]
			: []),
	];
	const newHeader = [...added, ...kept.map((field) => field.lines)].join(
		"\r\n",
	);
	return Buffer.concat([
		Buffer.from(newHeader, "latin1"),
		body.byteLength > 0 ? body : Buffer.from("\r\n\r\n"),
	]);
}
