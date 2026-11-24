import { createHash } from "node:crypto";
import { resolveTxt } from "node:dns/promises";

import { dkimVerify } from "mailauth/lib/dkim/verify.js";

import { db, eq, EmailPurpose, tables } from "@meetploy/db";
import {
	parseMailbox,
	untaggedEmailAddress,
	validateEmailCompose,
} from "@meetploy/shared";

import { resolveInboundRecipient } from "./inbound.js";
import { isAutomaticMessage, splitMessage } from "./mime.js";
import { consumeDailyQuota } from "./quotas.js";
import { isReplyRelayAddress } from "./reply-relay.js";
import { sendRawEmail } from "./send.js";

import type { SentEmail } from "./send.js";
import type { EmailComposeConfig } from "@meetploy/shared";

const MAX_COMPOSE_BYTES = 1024 * 1024;
const MAX_AGE_MS = 60 * 60 * 1000;
const MIME_HEADERS = [
	"mime-version",
	"content-type",
	"content-transfer-encoding",
];
const REQUIRED_SIGNED_HEADERS = ["from", "to", "subject", "date", "message-id"];

/** Strict, single-valued semantic headers avoid DKIM/parser differentials. */
function composeHeaders(raw: Uint8Array): Map<string, string> {
	const { header, body } = splitMessage(raw);
	if (
		raw.byteLength > MAX_COMPOSE_BYTES ||
		header.length > 32_768 ||
		body.byteLength <= 4 ||
		/[^\r]\n|\r[^\n]/.test(header)
	) {
		throw new Error("Invalid compose message size or line endings.");
	}
	const headers = new Map<string, string>();
	let last = "";
	for (const line of header.split("\r\n")) {
		if (
			Array.from(line).some((character) => {
				const code = character.charCodeAt(0);
				return (code < 32 && code !== 9) || code === 127;
			})
		) {
			throw new Error("Invalid compose header control character.");
		}
		if (/^[ \t]/.test(line)) {
			if (!last) {
				throw new Error("Invalid folded header.");
			}
			headers.set(last, (headers.get(last) ?? "") + " " + line.trim());
			continue;
		}
		const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*)$/.exec(line);
		if (!match) {
			throw new Error("Invalid compose header.");
		}
		last = match[1].toLowerCase();
		if (
			headers.has(last) &&
			last !== "received" &&
			last !== "dkim-signature" &&
			last !== "authentication-results" &&
			!last.startsWith("x-")
		) {
			throw new Error("Duplicate compose header.");
		}
		headers.set(last, match[2].trim());
	}
	return headers;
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
}> {
	const headers = composeHeaders(raw);
	const from = parseMailbox(headers.get("from") ?? "");
	if (!from || !config.senders.includes(from.address)) {
		throw new Error("The sender is not authorized to compose.");
	}
	if (
		!isSingleComposeRecipient(headers.get("to"), config.receive) ||
		headers.has("cc") ||
		headers.has("bcc") ||
		headers.has("resent-from") ||
		headers.has("resent-to")
	) {
		throw new Error("Send only to the single compose mailbox, without copies.");
	}
	if (
		isAutomaticMessage(raw) ||
		["list-id", "x-auto-response-suppress", "in-reply-to", "references"].some(
			(name) => headers.has(name),
		) ||
		/^(?:multipart\/report|message\/)/i.test(headers.get("content-type") ?? "")
	) {
		throw new Error("Only manually composed new messages are accepted.");
	}
	const date = Date.parse(headers.get("date") ?? "");
	if (
		!Number.isFinite(date) ||
		now - date > MAX_AGE_MS ||
		date - now > 5 * 60_000
	) {
		throw new Error("Compose messages must be less than one hour old.");
	}
	const messageId = headers.get("message-id") ?? "";
	if (!/^<[^<>\s]{1,250}>$/.test(messageId)) {
		throw new Error("A unique Message-ID is required.");
	}
	const instruction =
		/^\[to:([a-zA-Z0-9._%+!#$&'*=/?^`{|}~-]+@[a-zA-Z0-9.-]+)\] ([\x20-\x7e]{1,500})$/.exec(
			headers.get("subject") ?? "",
		);
	const recipient = instruction ? parseMailbox(instruction[1]) : null;
	if (
		!instruction ||
		!recipient ||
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
		throw new Error(
			"Use Subject: [to:customer@example.com] Your subject, with one external recipient.",
		);
	}
	const signatures = (
		splitMessage(raw).header.match(/^DKIM-Signature:/gim) ?? []
	).length;
	if (signatures < 1 || signatures > 5) {
		throw new Error("An aligned DKIM signature is required.");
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
	if (fixedFormat) {
		canonicalPlainBody(raw, fixedPlainEncoding(headers));
	}
	const required = [
		...REQUIRED_SIGNED_HEADERS,
		...(fixedFormat ? [] : MIME_HEADERS.filter((name) => headers.has(name))),
	];
	const authenticated =
		verification.headerFrom.length === 1 &&
		verification.headerFrom[0].toLowerCase() === from.address &&
		verification.results.some((result) => {
			const signed = (result.signingHeaders?.keys ?? "")
				.toLowerCase()
				.split(":")
				.map((key) => key.trim());
			return (
				result.status?.result === "pass" &&
				result.signingDomain?.toLowerCase() === from.domain &&
				["rsa-sha256", "ed25519-sha256"].includes(result.algo ?? "") &&
				result.canonBodyLengthLimited === false &&
				required.every((name) => signed.includes(name))
			);
		});
	if (!authenticated) {
		throw new Error(
			"Aligned DKIM must authenticate From, To, Subject, Date, Message-ID, MIME headers and the entire body.",
		);
	}
	return {
		sender: from.address,
		recipient: recipient.address,
		subject: instruction[2],
		messageId,
		headers,
	};
}

export function buildComposedMessage(
	raw: Uint8Array,
	config: EmailComposeConfig,
	input: { recipient: string; subject: string; headers: Map<string, string> },
): Uint8Array {
	const lines = [
		`From: ${config.from}`,
		`To: ${input.recipient}`,
		`Reply-To: ${parseMailbox(config.from)!.address}`,
		`Subject: ${input.subject}`,
		`Date: ${new Date().toUTCString()}`,
	];
	const fixedEncoding =
		config.format === "plain-utf8-quoted-printable"
			? fixedPlainEncoding(input.headers)
			: null;
	if (fixedEncoding) {
		// Never copy input MIME headers: constants determine decoding, and both
		// encodings decode an accepted body to the same signed text.
		lines.push(
			"MIME-Version: 1.0",
			"Content-Type: text/plain; charset=utf-8",
			`Content-Transfer-Encoding: ${fixedEncoding}`,
		);
	} else {
		for (const name of MIME_HEADERS) {
			if (input.headers.has(name)) {
				lines.push(`${name}: ${input.headers.get(name)}`);
			}
		}
	}
	return Buffer.concat([
		Buffer.from(lines.join("\r\n"), "latin1"),
		fixedEncoding
			? canonicalPlainBody(raw, fixedEncoding)
			: splitMessage(raw).body,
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
	const senderRoute = await resolveInboundRecipient(
		parseMailbox(config.from)!.address,
	);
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
	} catch {
		return {
			dropped:
				"Compose refused: sender authentication, freshness or message instructions failed.",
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
/**
 * The fixed plain profile accepts what common clients send for plain text:
 * Proton's UTF-8 quoted-printable and Apple Mail's `us-ascii` 7bit, whose
 * MIME-Version carries an RFC 5322 comment. Unsigned MIME metadata may only
 * choose between readings that decode an accepted body to the same text.
 */
function fixedPlainEncoding(
	headers: Map<string, string>,
): "quoted-printable" | "7bit" {
	const encoding = (
		headers.get("content-transfer-encoding") ?? "7bit"
	).toLowerCase();
	if (
		!/^text\/plain;\s*charset="?(?:utf-8|us-ascii)"?$/i.test(
			headers.get("content-type") ?? "",
		) ||
		!/^1\.0(?:\s*\((?:[^()\\]|\\.)*\))?$/.test(
			headers.get("mime-version") ?? "",
		) ||
		(encoding !== "quoted-printable" && encoding !== "7bit")
	) {
		throw new Error(
			"This compose mailbox accepts only plain text (UTF-8 quoted-printable or ASCII).",
		);
	}
	return encoding;
}
/** Signed compose To/Subject bind intent; trusted project config fixes decoding, not unsigned MIME. */
function canonicalPlainBody(
	raw: Uint8Array,
	encoding: "quoted-printable" | "7bit",
): Uint8Array {
	const body = Buffer.from(splitMessage(raw).body).toString("latin1");
	if (encoding === "7bit") {
		const content = body.slice(4);
		// Without "=" a 7bit body reads identically as quoted-printable, so an
		// unsigned Content-Transfer-Encoding cannot change what is delivered.
		if (
			content.length === 0 ||
			/[^\t\r\n\x20-\x7e]/.test(content) ||
			content.includes("=") ||
			/[^\r]\n|\r[^\n]/.test(content) ||
			content.split("\r\n").some((line) => line.length > 998)
		) {
			throw new Error("Invalid 7bit plain text.");
		}
		return Buffer.concat([
			Buffer.from("\r\n\r\n"),
			Buffer.from(content, "latin1"),
		]);
	}
	const prefix = "\r\n\r\nPloy-Compose: plain-utf8-quoted-printable\r\n\r\n";
	// Accept the old signed prelude for existing clients, but normal plain text needs none.
	const content = body.startsWith(prefix)
		? body.slice(prefix.length)
		: body.slice(4);
	if (
		content.length === 0 ||
		/[^\t\r\n\x20-\x7e]/.test(content) ||
		/=(?![0-9a-f]{2}|\r\n)/i.test(content) ||
		/[^\r]\n|\r[^\n]/.test(content) ||
		content.split("\r\n").some((line) => line.length > 76)
	) {
		throw new Error("Invalid quoted-printable plain text.");
	}
	const decoded = Buffer.from(
		content
			.replace(/=\r\n/g, "")
			.replace(/=([0-9a-f]{2})/gi, (_match, hex: string) =>
				String.fromCharCode(Number.parseInt(hex, 16)),
			),
		"latin1",
	);
	new TextDecoder("utf-8", { fatal: true }).decode(decoded);
	return Buffer.concat([
		Buffer.from("\r\n\r\n"),
		Buffer.from(content, "latin1"),
	]);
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
