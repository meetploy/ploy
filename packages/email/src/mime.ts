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
 * Headers a forwarded message keeps: its addressing, content, MIME structure
 * and threading. Everything else is dropped: the original sender's identity
 * and hops would break or spoof authentication when the message leaves through
 * Ploy, and receivers score the trace and spam-filter headers the original
 * provider added (`X-Proofpoint-*`, `X-Microsoft-Antispam`, …) as spam.
 */
const FORWARDED_HEADERS = new Set([
	"to",
	"cc",
	"subject",
	"date",
	"message-id",
	"in-reply-to",
	"references",
	"mime-version",
	"content-type",
	"content-transfer-encoding",
	"content-language",
	"content-disposition",
	"content-id",
	"content-description",
	"thread-topic",
	"thread-index",
	"importance",
	"priority",
	"x-priority",
	"auto-submitted",
]);

function isForwardedHeader(name: string): boolean {
	return FORWARDED_HEADERS.has(name.toLowerCase());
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

const ENCODED_WORD = /=\?([^?\s]+)\?([bq])\?([^?\s]*)\?=/gi;

/**
 * Decodes the MIME encoded-words (RFC 2047) in a header value read by
 * {@link messageHeader}. Raw UTF-8 (RFC 6532) is decoded too.
 */
export function decodeHeaderWords(value: string): string {
	const text = /[\x80-\xff]/.test(value)
		? Buffer.from(value, "latin1").toString("utf8")
		: value;
	return text
		.replace(/(\?=)\s+(?==\?[^?\s]+\?[bq]\?)/gi, "$1")
		.replace(
			ENCODED_WORD,
			(word, charset: string, encoding: string, data: string) => {
				const bytes =
					encoding.toLowerCase() === "b"
						? Buffer.from(data, "base64")
						: Buffer.from(
								data
									.replace(/_/g, " ")
									.replace(/=([0-9a-f]{2})/gi, (_, hex: string) =>
										String.fromCharCode(parseInt(hex, 16)),
									),
								"latin1",
							);
				try {
					return new TextDecoder(charset.split("*")[0]).decode(bytes);
				} catch {
					return word;
				}
			},
		);
}

/** A header value, as MIME encoded-words when it is not plain ASCII. */
export function encodeHeaderWords(value: string): string {
	const text = value.replace(/[\r\n]+/g, " ");
	if (/^[\x20-\x7e]*$/.test(text)) {
		return text;
	}
	const chunks: string[] = [];
	let chunk = "";
	for (const char of text) {
		if (Buffer.byteLength(chunk + char, "utf8") > 45) {
			chunks.push(chunk);
			chunk = "";
		}
		chunk += char;
	}
	chunks.push(chunk);
	return chunks
		.map(
			(part) => `=?UTF-8?B?${Buffer.from(part, "utf8").toString("base64")}?=`,
		)
		.join("\r\n ");
}

/**
 * Rewrites a received message for forwarding: only addressing, content and
 * threading headers are kept, then `From`, `Reply-To` and any extra headers
 * are prepended. The body is kept byte for byte.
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
		/** Replaces the Subject, given decoded. */
		subject?: string;
		headers?: Record<string, string>;
	},
): Uint8Array {
	const { header, body } = splitMessage(raw);
	const kept = headerFields(header).filter(
		(field) =>
			isForwardedHeader(field.name) &&
			!(
				options.subject !== undefined && field.name.toLowerCase() === "subject"
			) &&
			!(
				options.to !== undefined &&
				REPLY_STEERING_HEADERS.has(field.name.toLowerCase())
			),
	);
	const added = [
		`From: ${options.from}`,
		...(options.replyTo ? [`Reply-To: ${options.replyTo}`] : []),
		...(options.to !== undefined ? [`To: ${options.to}`] : []),
		...(options.subject !== undefined
			? [`Subject: ${encodeHeaderWords(options.subject)}`]
			: []),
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
		/** Replaces the Subject, given decoded. */
		subject?: string;
	},
): Uint8Array {
	const { header, body } = splitMessage(raw);
	const kept = headerFields(header).filter((field) => {
		const name = field.name.toLowerCase();
		return (
			RELAYED_REPLY_HEADERS.has(name) &&
			!(options.subject !== undefined && name === "subject")
		);
	});
	const added = [
		`From: ${options.from}`,
		`To: ${options.to}`,
		...(options.subject !== undefined
			? [`Subject: ${encodeHeaderWords(options.subject)}`]
			: []),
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
