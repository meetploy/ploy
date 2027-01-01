import { createHash } from "node:crypto";
import { resolveTxt } from "node:dns/promises";

import { dkimVerify } from "mailauth/lib/dkim/verify.js";

import { db, eq, EmailPurpose, tables } from "@meetploy/db";
import { logger } from "@meetploy/logger";
import {
	parseMailbox,
	untaggedEmailAddress,
	validateEmailCompose,
} from "@meetploy/shared";

import { findReceiveOnlyDomain } from "./domains.js";
import { resolveInboundRecipient } from "./inbound.js";
import {
	decodeHeaderWords,
	encodeHeaderWords,
	isAutomaticMessage,
	splitMessage,
} from "./mime.js";
import { consumeDailyQuota } from "./quotas.js";
import { isReplyRelayAddress } from "./reply-relay.js";
import { sendRawEmail } from "./send.js";

import type { SentEmail } from "./send.js";
import type { EmailComposeConfig } from "@meetploy/shared";
import type { DkimResult } from "mailauth/lib/dkim/verify.js";

const MAX_COMPOSE_BYTES = 1024 * 1024;
const MAX_AGE_MS = 60 * 60 * 1000;
const MAX_FUTURE_MS = 5 * 60_000;
const MAX_SUBJECT_LENGTH = 500;
const MIME_HEADERS = [
	"mime-version",
	"content-type",
	"content-transfer-encoding",
];
const REQUIRED_SIGNED_HEADERS = ["from", "to", "subject", "date", "message-id"];
const DKIM_ALGORITHMS = ["rsa-sha256", "ed25519-sha256"];
const LEGACY_PRELUDE = "Ploy-Compose: plain-utf8-quoted-printable\r\n\r\n";
const BARE_LINE_ENDING = /(?<!\r)\n|\r(?!\n)/;
/**
 * Trace and authentication fields that legitimately repeat. Apple Mail submits
 * its own Return-Path, which the receiving server adds again. None of them is
 * read for a compose decision.
 */
const REPEATABLE_HEADERS = new Set([
	"received",
	"return-path",
	"received-spf",
	"dkim-signature",
	"authentication-results",
	"arc-seal",
	"arc-message-signature",
	"arc-authentication-results",
]);

/**
 * A refused compose message. Its message names the failed check and is shown
 * to the project in email history, so it never carries secrets: only facts
 * about the sender's own message.
 */
export class ComposeRefusal extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "ComposeRefusal";
	}
}

function refuse(message: string): never {
	throw new ComposeRefusal(message);
}

/** Plain text taken from an authenticated compose message, already decoded. */
export interface ComposePlainText {
	text: string;
	/** RFC 3676 format=flowed, only when the sender's Content-Type is authenticated. */
	flowed: null | { delsp: boolean };
}

/** C0 controls and DEL, except the listed characters. */
function hasControlCharacter(text: string, allowed: string): boolean {
	return Array.from(text).some((character) => {
		const code = character.charCodeAt(0);
		return (code < 32 || code === 127) && !allowed.includes(character);
	});
}

/** Unfolded, single-valued header fields, refusing anything a parser could read two ways. */
function parseHeaderBlock(header: string): Map<string, string> {
	const headers = new Map<string, string>();
	let last = "";
	for (const line of header.split("\r\n")) {
		if (hasControlCharacter(line, "\t")) {
			refuse("A header line contains a control character.");
		}
		if (/^[ \t]/.test(line)) {
			if (!last) {
				refuse("The header block starts with a folded line.");
			}
			headers.set(last, (headers.get(last) ?? "") + " " + line.trim());
			continue;
		}
		const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*)$/.exec(line);
		if (!match) {
			refuse(`Malformed header line ${JSON.stringify(line.slice(0, 40))}.`);
		}
		last = match[1].toLowerCase();
		if (
			headers.has(last) &&
			!REPEATABLE_HEADERS.has(last) &&
			!last.startsWith("x-")
		) {
			refuse(`Duplicate ${match[1]} header.`);
		}
		headers.set(last, match[2].trim());
	}
	return headers;
}

/** Strict, single-valued semantic headers avoid DKIM/parser differentials. */
function composeHeaders(raw: Uint8Array): Map<string, string> {
	const { header, body } = splitMessage(raw);
	if (raw.byteLength > MAX_COMPOSE_BYTES) {
		refuse("The message is larger than 1 MiB.");
	}
	if (header.length > 32_768) {
		refuse("The message header is larger than 32 KiB.");
	}
	if (BARE_LINE_ENDING.test(header)) {
		refuse("The message header has bare CR or LF line endings.");
	}
	if (body.byteLength <= 4) {
		refuse("The message body is empty.");
	}
	return parseHeaderBlock(header);
}

/** Verify the stored raw email, never Authentication-Results supplied by a caller. */
export async function authenticateCompose(
	raw: Uint8Array,
	config: EmailComposeConfig,
	now = Date.now(),
	resolver?: (name: string, type: string) => Promise<string[][]>,
): Promise<{
	sender: string;
	recipient: string;
	subject: string;
	messageId: string;
	headers: Map<string, string>;
	plain: ComposePlainText | null;
}> {
	const headers = composeHeaders(raw);
	const from = parseMailbox(headers.get("from") ?? "");
	if (!from) {
		refuse("The From header is not a single mailbox.");
	}
	if (!config.senders.includes(from.address)) {
		refuse(`The sender ${from.address} is not an allowed compose sender.`);
	}
	if (!isSingleComposeRecipient(headers.get("to"), config.receive)) {
		refuse(
			`To must be only ${config.receive}, without other recipients or +tags.`,
		);
	}
	const copies = ["cc", "bcc", "resent-from", "resent-to"].filter((name) =>
		headers.has(name),
	);
	if (copies.length > 0) {
		refuse(`Send without copies; the message has ${copies.join(", ")}.`);
	}
	const threading = [
		"list-id",
		"x-auto-response-suppress",
		"in-reply-to",
		"references",
	].filter((name) => headers.has(name));
	if (threading.length > 0) {
		refuse(
			`Only new messages are accepted, not replies, forwards or list mail (${threading.join(", ")}).`,
		);
	}
	if (
		isAutomaticMessage(raw) ||
		/^(?:multipart\/report|message\/)/i.test(headers.get("content-type") ?? "")
	) {
		refuse("Automatic messages, reports and bounces are not accepted.");
	}
	const date = Date.parse(headers.get("date") ?? "");
	if (!Number.isFinite(date)) {
		refuse("The Date header is missing or unreadable.");
	}
	if (now - date > MAX_AGE_MS) {
		refuse(
			`The message is ${Math.round((now - date) / 60_000)} minutes old; compose messages must arrive within one hour of their Date.`,
		);
	}
	if (date - now > MAX_FUTURE_MS) {
		refuse(
			"The Date header is more than 5 minutes in the future; check the sending device's clock.",
		);
	}
	const messageId = headers.get("message-id") ?? "";
	if (!/^<[^<>\s]{1,250}>$/.test(messageId)) {
		refuse("A unique Message-ID is required.");
	}
	const { recipient, subject } = composeInstruction(
		headers.get("subject") ?? "",
		config,
	);
	const signatures = (
		splitMessage(raw).header.match(/^DKIM-Signature:/gim) ?? []
	).length;
	if (signatures < 1) {
		refuse("Aligned DKIM signature required: the message is not DKIM-signed.");
	}
	if (signatures > 5) {
		refuse("Aligned DKIM: the message carries more than 5 DKIM signatures.");
	}
	let lookups = 0;
	const dns =
		resolver ??
		(async (name: string, type: string) => {
			if (type !== "TXT" || ++lookups > 10) {
				throw new Error("DKIM DNS limit exceeded.");
			}
			return await resolveTxt(name);
		});
	const verification = await dkimVerify(Buffer.from(raw), {
		minBitLength: 2048,
		resolver: dns,
	});
	// A fixed trusted format binds interpretation independently of unsigned MIME metadata.
	const fixedFormat = config.format === "plain-utf8-quoted-printable";
	const required = [
		...REQUIRED_SIGNED_HEADERS,
		...(fixedFormat ? [] : MIME_HEADERS.filter((name) => headers.has(name))),
	];
	const qualifying = verification.results.filter(
		(result) =>
			result.status?.result === "pass" &&
			result.signingDomain?.toLowerCase() === from.domain &&
			DKIM_ALGORITHMS.includes(result.algo ?? "") &&
			result.canonBodyLengthLimited === false &&
			required.every((name) => signedHeaders(result).has(name)),
	);
	if (
		verification.headerFrom.length !== 1 ||
		verification.headerFrom[0].toLowerCase() !== from.address
	) {
		refuse("Aligned DKIM requires exactly one From mailbox.");
	}
	if (qualifying.length === 0) {
		refuse(dkimRefusal(verification.results, from.domain, required));
	}
	// Headers an authenticating signature covers; the body is always covered.
	const authenticated = new Set(
		qualifying.flatMap((result) => [...signedHeaders(result)]),
	);
	return {
		sender: from.address,
		recipient,
		subject,
		messageId,
		headers,
		plain: fixedFormat ? fixedPlainText(raw, headers, authenticated) : null,
	};
}

function signedHeaders(result: DkimResult): Set<string> {
	return new Set(
		(result.signingHeaders?.keys ?? "")
			.toLowerCase()
			.split(":")
			.map((key) => key.trim())
			.filter(Boolean),
	);
}

/** Names the reason no aligned signature authenticated the message. */
function dkimRefusal(
	results: DkimResult[],
	domain: string,
	required: string[],
): string {
	const signed = results.filter((result) => result.signingDomain);
	if (signed.length === 0) {
		return "Aligned DKIM signature required: the message is not DKIM-signed.";
	}
	const aligned = signed.filter(
		(result) => result.signingDomain?.toLowerCase() === domain,
	);
	if (aligned.length === 0) {
		const domains = [
			...new Set(signed.map((result) => result.signingDomain?.toLowerCase())),
		].join(", ");
		return `Aligned DKIM signature required: the message is signed by ${domains}, not ${domain}. Enable DKIM signing for ${domain} at its mail provider.`;
	}
	const problems = aligned.map((result) => {
		const issues: string[] = [];
		if (result.status?.policy?.["dkim-rules"] === "weak-key") {
			issues.push("uses a key shorter than 2048 bits");
		} else if (result.status?.result !== "pass") {
			issues.push(
				`did not verify (${result.status?.result ?? "unknown"}${result.status?.comment ? `: ${result.status.comment}` : ""})`,
			);
		}
		if (!DKIM_ALGORITHMS.includes(result.algo ?? "")) {
			issues.push(`uses ${result.algo ?? "an unknown algorithm"}`);
		}
		if (result.canonBodyLengthLimited !== false) {
			issues.push("covers only part of the body (l=)");
		}
		const keys = signedHeaders(result);
		const missing = required.filter((name) => !keys.has(name));
		if (missing.length > 0) {
			issues.push(`does not sign ${missing.join(", ")}`);
		}
		return issues.join(", ");
	});
	return `Aligned DKIM must authenticate ${required.join(", ")} and the entire body; the ${domain} signature ${problems.join("; another ")}.`;
}

/** The signed subject instruction: one external recipient and the subject the customer sees. */
function composeInstruction(
	value: string,
	config: EmailComposeConfig,
): { recipient: string; subject: string } {
	const decoded = decodeHeaderWords(value).trim();
	const instruction =
		/^\[to:([a-zA-Z0-9._%+!#$&'*=/?^`{|}~-]+@[a-zA-Z0-9.-]+)\][ \t]+(.*)$/.exec(
			decoded,
		);
	if (!instruction) {
		refuse(
			"The Subject must start with [to:customer@example.com] followed by the subject.",
		);
	}
	const subject = instruction[2].trim();
	if (
		subject.length === 0 ||
		subject.length > MAX_SUBJECT_LENGTH ||
		hasControlCharacter(subject, "")
	) {
		refuse(
			`The subject after the [to:] instruction must be 1–${MAX_SUBJECT_LENGTH} characters of text.`,
		);
	}
	const recipient = parseMailbox(instruction[1]);
	if (!recipient) {
		refuse(`The [to:] recipient ${instruction[1]} is not a valid address.`);
	}
	if (
		/^(?:mailer-daemon|postmaster)$/i.test(recipient.localPart.split("+")[0]) ||
		[
			config.receive,
			parseMailbox(config.from)?.address,
			...config.senders,
		].some(
			(address) =>
				address &&
				untaggedEmailAddress(address) ===
					untaggedEmailAddress(recipient.address),
		) ||
		isReplyRelayAddress(recipient.address)
	) {
		refuse(
			`The [to:] recipient ${recipient.address} is a sender, support, compose, relay or bounce address; use one external recipient.`,
		);
	}
	return { recipient: recipient.address, subject };
}

export function buildComposedMessage(
	raw: Uint8Array,
	config: EmailComposeConfig,
	input: {
		recipient: string;
		subject: string;
		headers: Map<string, string>;
		plain?: ComposePlainText | null;
	},
): Uint8Array {
	const lines = [
		`From: ${config.from}`,
		`To: ${input.recipient}`,
		`Reply-To: ${parseMailbox(config.from)!.address}`,
		`Subject: ${encodeHeaderWords(input.subject)}`,
		`Date: ${new Date().toUTCString()}`,
	];
	if (config.format === "plain-utf8-quoted-printable") {
		// Never copy input MIME headers: Ploy writes constant headers for text it
		// decoded itself, so no input metadata selects how the customer reads it.
		const plain = input.plain ?? fixedPlainText(raw, input.headers, new Set());
		const { encoding, body } = encodePlainBody(plain.text);
		lines.push(
			"MIME-Version: 1.0",
			`Content-Type: text/plain; charset=utf-8${plain.flowed ? `; format=flowed${plain.flowed.delsp ? "; delsp=yes" : ""}` : ""}`,
			`Content-Transfer-Encoding: ${encoding}`,
		);
		return Buffer.concat([
			Buffer.from(lines.join("\r\n"), "latin1"),
			Buffer.from("\r\n\r\n"),
			body,
		]);
	}
	for (const name of MIME_HEADERS) {
		if (input.headers.has(name)) {
			lines.push(`${name}: ${input.headers.get(name)}`);
		}
	}
	return Buffer.concat([
		Buffer.from(lines.join("\r\n"), "latin1"),
		splitMessage(raw).body,
	]);
}

/** Native platform interception; null means ordinary worker-delivered mail. */
export async function composeInboundEmail(
	row: {
		id: string;
		organizationId: string;
		projectId: string | null;
		recipient: string;
	},
	raw: Uint8Array,
): Promise<null | { dropped: string } | { sent: SentEmail }> {
	if (!row.projectId) {
		return null;
	}
	const binding = await db.query.projectEmailBinding.findFirst({
		where: { projectId: row.projectId },
	});
	const config = binding?.compose;
	if (
		!config ||
		untaggedEmailAddress(config.receive) !== untaggedEmailAddress(row.recipient)
	) {
		return null;
	}
	if (row.recipient !== config.receive.toLowerCase()) {
		return { dropped: "Compose +tags are not accepted." };
	}
	const routes = await db.query.emailRoute.findMany({
		where: { projectId: row.projectId },
		columns: { pattern: true },
	});
	validateEmailCompose(config, {
		receive: routes.map((route) => route.pattern),
		allowed_from: binding.allowedFrom,
	});
	const sender = parseMailbox(config.from)!;
	const receiveOnly = await findReceiveOnlyDomain(row.organizationId, [
		sender.domain,
		parseMailbox(row.recipient)!.domain,
	]);
	if (receiveOnly) {
		return {
			dropped: `${receiveOnly} only receives email: compose cannot use it.`,
		};
	}
	const senderRoute = await resolveInboundRecipient(sender.address);
	if (
		!senderRoute ||
		senderRoute.error ||
		senderRoute.projectId !== row.projectId ||
		senderRoute.organizationId !== row.organizationId
	) {
		return {
			dropped:
				"The compose sender no longer receives replies for this project.",
		};
	}
	let input;
	try {
		input = await authenticateCompose(raw, config);
	} catch (error) {
		if (error instanceof ComposeRefusal) {
			return { dropped: `Compose refused: ${error.message}`.slice(0, 1000) };
		}
		logger.error("Compose verification failed unexpectedly", {
			inboundId: row.id,
			error,
		});
		return {
			dropped:
				"Compose refused: the message could not be verified because of an internal error.",
		};
	}

	const dedupeKey = createHash("sha256")
		.update(JSON.stringify([row.projectId, input.sender, input.messageId]))
		.digest("hex");
	const [claim] = await db
		.insert(tables.emailComposeDispatch)
		.values({ projectId: row.projectId, inboundId: row.id, dedupeKey })
		.onConflictDoNothing()
		.returning({ id: tables.emailComposeDispatch.id });
	if (!claim) {
		return {
			dropped:
				"This compose message already has a dispatch claim; it will not be sent again.",
		};
	}
	// After this durable claim, no error or worker retry may dispatch a second time.
	try {
		if (!(await consumeDailyQuota(row.projectId, "compose", 25))) {
			await db
				.update(tables.emailComposeDispatch)
				.set({ status: "failed" })
				.where(eq(tables.emailComposeDispatch.id, claim.id));
			return {
				dropped: "The compose limit of 25 messages per UTC day was reached.",
			};
		}
		const sent = await sendRawEmail({
			inboundId: row.id,
			organizationId: row.organizationId,
			projectId: row.projectId,
			purpose: EmailPurpose.WORKER,
			from: config.from,
			to: [input.recipient],
			subject: input.subject,
			raw: buildComposedMessage(raw, config, input),
		});
		await db
			.update(tables.emailComposeDispatch)
			.set({ status: "sent", providerMessageId: sent.providerMessageId })
			.where(eq(tables.emailComposeDispatch.id, claim.id));
		return { sent };
	} catch {
		await db
			.update(tables.emailComposeDispatch)
			.set({ status: "failed" })
			.where(eq(tables.emailComposeDispatch.id, claim.id));
		return {
			dropped:
				"Compose dispatch failed or its outcome is uncertain. Inspect delivery history before composing a new message.",
		};
	}
}

interface ContentType {
	type: string;
	params: Map<string, string>;
}

function parseContentType(value: string): ContentType {
	const match =
		/^([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+)[ \t]*((?:;.*)?)$/i.exec(
			value.trim(),
		);
	if (!match) {
		refuse(`Unreadable Content-Type ${JSON.stringify(value.slice(0, 60))}.`);
	}
	const params = new Map<string, string>();
	let rest = match[2];
	while (rest && !/^;[ \t]*$/.test(rest)) {
		const param =
			/^;[ \t]*([a-z0-9!#$&^_.+*-]+)[ \t]*=[ \t]*("(?:[^"\\]|\\.)*"|[^\s;"]+)[ \t]*/i.exec(
				rest,
			);
		if (!param) {
			refuse(`Unreadable Content-Type parameters in ${match[1]}.`);
		}
		const name = param[1].toLowerCase();
		if (params.has(name)) {
			refuse(`Duplicate Content-Type parameter ${name}.`);
		}
		params.set(
			name,
			param[2].startsWith('"')
				? param[2].slice(1, -1).replace(/\\(.)/g, "$1")
				: param[2],
		);
		rest = rest.slice(param[0].length);
	}
	return { type: match[1].toLowerCase(), params };
}

/**
 * The fixed plain profile reads the text a sender wrote, whichever common
 * client wrote it: Proton's UTF-8 quoted-printable, Apple Mail's `us-ascii`
 * 7bit (whose MIME-Version carries a comment), Gmail's plain 7bit, and the
 * text/plain alternative of a Gmail or Apple Mail rich-text message.
 *
 * MIME metadata decides how the body is read only where DKIM authenticates
 * it: a signed Content-Type picks the charset and may be
 * multipart/alternative (its part headers sit inside the signed body), and a
 * signed Content-Transfer-Encoding picks the decoder. Unsigned metadata may
 * only choose between readings that cannot deliver different text: the body
 * is read as quoted-printable whenever it is valid quoted-printable, and
 * literally only when it is not, so changing an unsigned header can turn an
 * accepted message into a refused one but never into other text.
 */
function fixedPlainText(
	raw: Uint8Array,
	headers: Map<string, string>,
	authenticated: Set<string>,
): ComposePlainText {
	if (
		!/^1\.0(?:\s*\((?:[^()\\]|\\.)*\))?$/.test(
			headers.get("mime-version") ?? "",
		)
	) {
		refuse("MIME-Version: 1.0 is required.");
	}
	const typeSigned = authenticated.has("content-type");
	const contentType = parseContentType(
		headers.get("content-type") ?? "text/plain; charset=us-ascii",
	);
	const encoding = (
		headers.get("content-transfer-encoding") ?? "7bit"
	).toLowerCase();
	const content = Buffer.from(splitMessage(raw).body)
		.toString("latin1")
		.slice(4);
	if (contentType.type.startsWith("multipart/")) {
		if (!typeSigned) {
			refuse(
				"Rich-text (multipart) messages are accepted only when DKIM signs their Content-Type; send plain text instead.",
			);
		}
		if (!["7bit", "8bit", "binary"].includes(encoding)) {
			refuse(`A multipart message cannot use transfer encoding ${encoding}.`);
		}
		return alternativePlainText(contentType, content);
	}
	if (contentType.type !== "text/plain") {
		refuse(
			`Only plain text, or rich text with a plain-text alternative, is accepted; this message is ${contentType.type}.`,
		);
	}
	const charset = (
		contentType.params.get("charset") ?? "us-ascii"
	).toLowerCase();
	if (!typeSigned && charset !== "utf-8" && charset !== "us-ascii") {
		refuse(
			`Plain text must be UTF-8 or ASCII when DKIM does not sign Content-Type; this message is ${charset}.`,
		);
	}
	const text = stripLegacyPrelude(content);
	const bytes = authenticated.has("content-transfer-encoding")
		? decodeTransfer(text, encoding)
		: decodeUnsignedTransfer(text, encoding);
	return {
		text: decodeCharset(bytes, typeSigned ? charset : "utf-8"),
		flowed: typeSigned ? flowedFormat(contentType) : null,
	};
}

/** The text/plain part of an authenticated multipart/alternative; HTML is ignored. */
function alternativePlainText(
	contentType: ContentType,
	content: string,
): ComposePlainText {
	if (contentType.type !== "multipart/alternative") {
		refuse(
			`Attachments and inline images are not accepted (${contentType.type}); send text only.`,
		);
	}
	const boundary = contentType.params.get("boundary");
	if (!boundary || !/^[\x20-\x7e]{1,70}$/.test(boundary)) {
		refuse("The multipart boundary is missing or invalid.");
	}
	const segments = ("\r\n" + content).split("\r\n--" + boundary);
	const closing = segments.at(-1) ?? "";
	if (segments.length < 3 || !closing.startsWith("--")) {
		refuse("The multipart message is not properly delimited or closed.");
	}
	let plain: ComposePlainText | null = null;
	let html = 0;
	for (const segment of segments.slice(1, -1)) {
		const delimiter = /^[ \t]*\r\n/.exec(segment);
		if (!delimiter) {
			refuse("The multipart message is not properly delimited or closed.");
		}
		const part = segment.slice(delimiter[0].length);
		const end = part.startsWith("\r\n") ? 0 : part.indexOf("\r\n\r\n");
		if (end < 0) {
			refuse("A multipart part has no header separator.");
		}
		const headers =
			end === 0
				? new Map<string, string>()
				: parseHeaderBlock(part.slice(0, end));
		const body = part.slice(end === 0 ? 2 : end + 4);
		const type = parseContentType(
			headers.get("content-type") ?? "text/plain; charset=us-ascii",
		);
		if (/^attachment\b/i.test(headers.get("content-disposition") ?? "")) {
			refuse("Attachments are not accepted.");
		}
		if (type.type === "text/html") {
			html++;
			continue;
		}
		if (type.type !== "text/plain") {
			refuse(
				`Attachments and inline images are not accepted (${type.type}); send text only.`,
			);
		}
		if (plain) {
			refuse("The message has more than one plain-text part.");
		}
		const bytes = decodeTransfer(
			body,
			(headers.get("content-transfer-encoding") ?? "7bit").toLowerCase(),
		);
		plain = {
			text: decodeCharset(bytes, type.params.get("charset") ?? "us-ascii"),
			flowed: flowedFormat(type),
		};
	}
	if (!plain || html > 1) {
		refuse(
			"A rich-text message must contain exactly one plain-text alternative.",
		);
	}
	return plain;
}

function flowedFormat(contentType: ContentType): ComposePlainText["flowed"] {
	return contentType.params.get("format")?.toLowerCase() === "flowed"
		? { delsp: contentType.params.get("delsp")?.toLowerCase() === "yes" }
		: null;
}

/** Accept the old signed prelude for existing clients, but normal plain text needs none. */
function stripLegacyPrelude(content: string): string {
	return content.startsWith(LEGACY_PRELUDE)
		? content.slice(LEGACY_PRELUDE.length)
		: content;
}

function isQuotedPrintable(content: string): boolean {
	return (
		!/[^\t\r\n\x20-\x7e]/.test(content) &&
		!/=(?![0-9a-f]{2}|\r\n|$)/i.test(content) &&
		!BARE_LINE_ENDING.test(content) &&
		content.split("\r\n").every((line) => line.length <= 76)
	);
}

/** Decoding chosen by authenticated metadata. */
function decodeTransfer(content: string, encoding: string): Buffer {
	switch (encoding) {
		case "quoted-printable":
			if (!isQuotedPrintable(content)) {
				refuse("The quoted-printable text is invalid.");
			}
			return decodeQuotedPrintable(content);
		case "base64": {
			const compact = content.replace(/\r\n/g, "");
			if (
				BARE_LINE_ENDING.test(content) ||
				!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
					compact,
				)
			) {
				refuse("The base64 text is invalid.");
			}
			return Buffer.from(compact, "base64");
		}
		case "7bit":
		case "8bit":
		case "binary":
			return literalText(content, encoding === "7bit");
		default:
			refuse(`Unsupported transfer encoding ${encoding}.`);
	}
}

/**
 * Decoding when the transfer encoding is not authenticated: quoted-printable
 * wins whenever the body is valid quoted-printable, so a literal reading is
 * accepted only where no quoted-printable reading exists.
 */
function decodeUnsignedTransfer(content: string, encoding: string): Buffer {
	if (encoding === "quoted-printable") {
		return decodeTransfer(content, encoding);
	}
	if (encoding !== "7bit" && encoding !== "8bit") {
		refuse(
			`Transfer encoding ${encoding} is accepted only when DKIM signs Content-Transfer-Encoding; send plain text.`,
		);
	}
	if (content.includes("=") && isQuotedPrintable(content)) {
		refuse(
			"The text is marked 7bit/8bit, but its = sequences also read as quoted-printable and DKIM does not sign Content-Transfer-Encoding; avoid =XX sequences such as =3D or =20.",
		);
	}
	return literalText(content, encoding === "7bit");
}

function literalText(content: string, sevenBit: boolean): Buffer {
	if (BARE_LINE_ENDING.test(content)) {
		refuse("The text has bare CR or LF line endings.");
	}
	if (content.split("\r\n").some((line) => line.length > 998)) {
		refuse("A text line is longer than 998 characters.");
	}
	if (sevenBit && /[\x80-\xff]/.test(content)) {
		refuse("The text is marked 7bit but contains 8-bit characters.");
	}
	return Buffer.from(content, "latin1");
}

function decodeQuotedPrintable(content: string): Buffer {
	return Buffer.from(
		content
			// A part may end in a soft break right before its multipart delimiter.
			.replace(/=(?:\r\n|$)/g, "")
			.replace(/=([0-9a-f]{2})/gi, (_match, hex: string) =>
				String.fromCharCode(Number.parseInt(hex, 16)),
			),
		"latin1",
	);
}

const CHARSETS: Record<string, string> = {
	"utf-8": "utf-8",
	utf8: "utf-8",
	"us-ascii": "utf-8",
	ascii: "utf-8",
	"iso-8859-1": "iso-8859-1",
	"iso-8859-15": "iso-8859-15",
	"windows-1252": "windows-1252",
};

function decodeCharset(bytes: Buffer, charset: string): string {
	const label = CHARSETS[charset.toLowerCase()];
	if (!label) {
		refuse(`Unsupported charset ${charset}; send UTF-8 text.`);
	}
	let text: string;
	try {
		text = new TextDecoder(label, { fatal: true }).decode(bytes);
	} catch {
		refuse(`The text is not valid ${charset}.`);
	}
	text = text.replace(/\r\n|\r|\n/g, "\r\n");
	if (hasControlCharacter(text, "\t\r\n")) {
		refuse("The text contains control characters.");
	}
	if (text.trim().length === 0) {
		refuse("The message text is empty.");
	}
	return text;
}

/** ASCII text goes out as written; anything else as UTF-8 quoted-printable. */
function encodePlainBody(text: string): {
	encoding: "7bit" | "quoted-printable";
	body: Buffer;
} {
	const lines = text.split("\r\n");
	if (
		/^[\t\r\n\x20-\x7e]*$/.test(text) &&
		lines.every((line) => line.length <= 998)
	) {
		return { encoding: "7bit", body: Buffer.from(text, "latin1") };
	}
	const encoded = lines.map((line) => {
		const bytes = Buffer.from(line, "utf8");
		let output = "";
		let current = "";
		bytes.forEach((byte, index) => {
			const literal =
				(byte >= 33 && byte <= 126 && byte !== 61) ||
				((byte === 32 || byte === 9) && index < bytes.length - 1);
			const token = literal
				? String.fromCharCode(byte)
				: "=" + byte.toString(16).toUpperCase().padStart(2, "0");
			if (current.length + token.length > 75) {
				output += current + "=\r\n";
				current = "";
			}
			current += token;
		});
		return output + current;
	});
	return {
		encoding: "quoted-printable",
		body: Buffer.from(encoded.join("\r\n"), "latin1"),
	};
}

/** Accept ordinary single-mailbox formatting, never a list or RFC group. */
function isSingleComposeRecipient(
	value: string | undefined,
	expected: string,
): boolean {
	const to = value?.trim();
	if (!to) {
		return false;
	}
	if (to.toLowerCase() === expected.toLowerCase()) {
		return true;
	}
	const single = /^(?:"[^"\\\r\n]*"|[a-z0-9 ._'-]+)\s*<([^<>,\s]+)>$/i.exec(to);
	return (
		single !== null &&
		parseMailbox(single[1])?.address === expected.toLowerCase()
	);
}
