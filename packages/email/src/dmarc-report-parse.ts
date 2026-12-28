import { isIP } from "node:net";
import { gunzipSync, inflateRawSync } from "node:zlib";

import { XMLParser } from "fast-xml-parser";

import type { EmailDmarcReportRecord } from "@meetploy/db";

/**
 * Parses DMARC aggregate reports (RFC 7489 section 7.2 and appendix C) out of
 * received email. Everything here is untrusted input: decompression is capped,
 * the XML parser never sees a DTD, and every field is validated.
 */

/** Largest decompressed XML of one report. */
export const MAX_DMARC_REPORT_XML_BYTES = 10 * 1024 * 1024;
/** Reports read from one email. */
export const MAX_DMARC_REPORTS_PER_EMAIL = 5;
/** Rows of one report. Larger reports are rejected, not truncated. */
export const MAX_DMARC_REPORT_RECORDS = 10_000;
/** A report may cover at most this long (RFC 7489 asks for 24 hours). */
const MAX_REPORT_SPAN_MS = 31 * 24 * 60 * 60 * 1000;
const MAX_MIME_DEPTH = 5;
const MAX_MIME_PARTS = 50;
const MAX_ZIP_ENTRIES = 20;
const MAX_AUTH_RESULTS = 10;
const MAX_REASONS = 5;

export class DmarcReportError extends Error {
	public constructor(message: string) {
		super(message);
		this.name = "DmarcReportError";
	}
}

export interface ParsedDmarcReport {
	reporterOrg: string;
	reporterEmail: string | null;
	reportId: string;
	beginAt: Date;
	endAt: Date;
	policy: {
		domain: string;
		p: string;
		sp: string | null;
		pct: number | null;
		adkim: string | null;
		aspf: string | null;
	};
	records: EmailDmarcReportRecord[];
	/** Rows dropped because a required field was missing or invalid. */
	skippedRecords: number;
}

// ---------------------------------------------------------------------------
// MIME

interface MimePart {
	headers: Map<string, string>;
	body: string;
}

function parseHeaders(block: string): Map<string, string> {
	const headers = new Map<string, string>();
	const unfolded = block.replace(/\r?\n[ \t]+/g, " ");
	for (const line of unfolded.split(/\r?\n/)) {
		const colon = line.indexOf(":");
		if (colon <= 0) {
			continue;
		}
		const name = line.slice(0, colon).trim().toLowerCase();
		if (!headers.has(name)) {
			headers.set(name, line.slice(colon + 1).trim());
		}
	}
	return headers;
}

/** Splits a MIME entity (latin1, so offsets are bytes) into headers and body. */
function splitEntity(text: string): MimePart {
	const match = /\r?\n\r?\n/.exec(text);
	if (!match) {
		return { headers: parseHeaders(text), body: "" };
	}
	return {
		headers: parseHeaders(text.slice(0, match.index)),
		body: text.slice(match.index + match[0].length),
	};
}

function headerParam(value: string, name: string): string | null {
	const match = new RegExp(
		`;\\s*${name}\\*?\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`,
		"i",
	).exec(value);
	return match ? (match[1] ?? match[2] ?? null) : null;
}

function decodeQuotedPrintable(body: string): Buffer {
	const text = body.replace(/=\r?\n/g, "");
	const bytes: number[] = [];
	for (let index = 0; index < text.length; index++) {
		const char = text.charCodeAt(index);
		if (
			char === 0x3d &&
			/^[0-9A-Fa-f]{2}$/.test(text.slice(index + 1, index + 3))
		) {
			bytes.push(Number.parseInt(text.slice(index + 1, index + 3), 16));
			index += 2;
			continue;
		}
		bytes.push(char & 0xff);
	}
	return Buffer.from(bytes);
}

function decodeBody(part: MimePart): Buffer {
	const encoding = (part.headers.get("content-transfer-encoding") ?? "")
		.trim()
		.toLowerCase();
	if (encoding === "base64") {
		return Buffer.from(part.body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
	}
	if (encoding === "quoted-printable") {
		return decodeQuotedPrintable(part.body);
	}
	return Buffer.from(part.body, "latin1");
}

function collectLeaves(
	part: MimePart,
	depth: number,
	leaves: Buffer[],
	budget: { parts: number },
): void {
	if (--budget.parts < 0) {
		throw new DmarcReportError("The email has too many MIME parts.");
	}
	const contentType = part.headers.get("content-type") ?? "text/plain";
	if (/^\s*multipart\//i.test(contentType)) {
		const boundary = headerParam(contentType, "boundary");
		if (!boundary || depth >= MAX_MIME_DEPTH) {
			return;
		}
		const delimiter = `--${boundary}`;
		const sections = part.body.split(
			new RegExp(
				`(?:^|\\r?\\n)${escapeRegExp(delimiter)}(?:--)?[ \\t]*(?=\\r?\\n|$)`,
			),
		);
		// The first section is the preamble, the last the epilogue.
		for (const section of sections.slice(1, -1)) {
			collectLeaves(
				splitEntity(section.replace(/^\r?\n/, "")),
				depth + 1,
				leaves,
				budget,
			);
		}
		return;
	}
	if (/^\s*message\/rfc822/i.test(contentType) && depth < MAX_MIME_DEPTH) {
		collectLeaves(
			splitEntity(decodeBody(part).toString("latin1")),
			depth + 1,
			leaves,
			budget,
		);
		return;
	}
	leaves.push(decodeBody(part));
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type ReportFormat = "gzip" | "zip" | "xml";

function sniff(data: Uint8Array): ReportFormat | null {
	if (data[0] === 0x1f && data[1] === 0x8b) {
		return "gzip";
	}
	if (
		data[0] === 0x50 &&
		data[1] === 0x4b &&
		data[2] === 0x03 &&
		data[3] === 0x04
	) {
		return "zip";
	}
	const head = Buffer.from(data.subarray(0, 512))
		.toString("utf8")
		.replace(/^\uFEFF/, "")
		.trimStart();
	return head.startsWith("<?xml") || /^<(?:[\w-]+:)?feedback[\s>]/.test(head)
		? "xml"
		: null;
}

// ---------------------------------------------------------------------------
// Decompression

function capError(): DmarcReportError {
	return new DmarcReportError(
		`A report is larger than ${MAX_DMARC_REPORT_XML_BYTES / 1024 / 1024} MB uncompressed.`,
	);
}

function inflateCapped(inflate: () => Buffer): Buffer {
	try {
		return inflate();
	} catch (error) {
		if (
			error instanceof RangeError ||
			(error instanceof Error &&
				"code" in error &&
				error.code === "ERR_BUFFER_TOO_LARGE")
		) {
			throw capError();
		}
		throw new DmarcReportError("A compressed report could not be read.");
	}
}

/** Reads the `.xml` entries of a zip archive, without trusting its sizes. */
function unzip(data: Buffer): Buffer[] {
	const eocdMin = 22;
	let eocd = -1;
	for (
		let offset = data.length - eocdMin;
		offset >= Math.max(0, data.length - eocdMin - 0xffff);
		offset--
	) {
		if (data.readUInt32LE(offset) === 0x06054b50) {
			eocd = offset;
			break;
		}
	}
	if (eocd < 0) {
		throw new DmarcReportError("A zip attachment is not a valid archive.");
	}
	const entries = data.readUInt16LE(eocd + 10);
	let offset = data.readUInt32LE(eocd + 16);
	if (entries > MAX_ZIP_ENTRIES) {
		throw new DmarcReportError("A zip attachment has too many files.");
	}
	const files: Buffer[] = [];
	for (let index = 0; index < entries; index++) {
		if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50) {
			throw new DmarcReportError("A zip attachment is not a valid archive.");
		}
		const flags = data.readUInt16LE(offset + 8);
		const method = data.readUInt16LE(offset + 10);
		const compressedSize = data.readUInt32LE(offset + 20);
		const nameLength = data.readUInt16LE(offset + 28);
		const extraLength = data.readUInt16LE(offset + 30);
		const commentLength = data.readUInt16LE(offset + 32);
		const localOffset = data.readUInt32LE(offset + 42);
		const name = data
			.subarray(offset + 46, offset + 46 + nameLength)
			.toString("utf8");
		offset += 46 + nameLength + extraLength + commentLength;

		if (!/\.xml$/i.test(name) || (flags & 0x1) !== 0) {
			continue;
		}
		if (
			localOffset + 30 > data.length ||
			data.readUInt32LE(localOffset) !== 0x04034b50
		) {
			throw new DmarcReportError("A zip attachment is not a valid archive.");
		}
		const start =
			localOffset +
			30 +
			data.readUInt16LE(localOffset + 26) +
			data.readUInt16LE(localOffset + 28);
		const end = start + compressedSize;
		if (end > data.length) {
			throw new DmarcReportError("A zip attachment is truncated.");
		}
		const content = data.subarray(start, end);
		if (method === 0) {
			if (content.length > MAX_DMARC_REPORT_XML_BYTES) {
				throw capError();
			}
			files.push(Buffer.from(content));
		} else if (method === 8) {
			files.push(
				inflateCapped(() =>
					inflateRawSync(content, {
						maxOutputLength: MAX_DMARC_REPORT_XML_BYTES,
					}),
				),
			);
		} else {
			throw new DmarcReportError(
				"A zip attachment uses an unsupported compression method.",
			);
		}
	}
	return files;
}

function toXml(data: Buffer, format: ReportFormat): Buffer[] {
	if (format === "gzip") {
		return [
			inflateCapped(() =>
				gunzipSync(data, { maxOutputLength: MAX_DMARC_REPORT_XML_BYTES }),
			),
		];
	}
	if (format === "zip") {
		return unzip(data);
	}
	if (data.length > MAX_DMARC_REPORT_XML_BYTES) {
		throw capError();
	}
	return [data];
}

/**
 * The XML documents of the aggregate reports attached to a raw email: gzip,
 * zip or plain XML, found by their content rather than their declared type.
 */
export function extractDmarcReportXml(raw: Uint8Array): string[] {
	const leaves: Buffer[] = [];
	collectLeaves(splitEntity(Buffer.from(raw).toString("latin1")), 0, leaves, {
		parts: MAX_MIME_PARTS,
	});
	const documents: string[] = [];
	for (const leaf of leaves) {
		const format = sniff(leaf);
		if (!format) {
			continue;
		}
		for (const xml of toXml(leaf, format)) {
			if (sniff(xml) !== "xml") {
				continue;
			}
			documents.push(xml.toString("utf8"));
			if (documents.length > MAX_DMARC_REPORTS_PER_EMAIL) {
				throw new DmarcReportError(
					`The email has more than ${MAX_DMARC_REPORTS_PER_EMAIL} reports.`,
				);
			}
		}
	}
	return documents;
}

// ---------------------------------------------------------------------------
// XML

const parser = new XMLParser({
	ignoreAttributes: true,
	ignoreDeclaration: true,
	ignorePiTags: true,
	parseTagValue: false,
	parseAttributeValue: false,
	trimValues: true,
	removeNSPrefix: true,
	// DTDs are rejected before parsing, so only the five predefined XML
	// entities can occur.
	processEntities: true,
	htmlEntities: false,
	maxNestedTags: 20,
});

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function list(value: unknown): unknown[] {
	if (value === undefined || value === null) {
		return [];
	}
	return Array.isArray(value) ? value : [value];
}

function text(value: unknown, max = 255): string | null {
	if (typeof value !== "string" && typeof value !== "number") {
		return null;
	}
	const result = String(value)
		.replace(/\p{Cc}/gu, "")
		.trim();
	return result.length > 0 ? result.slice(0, max) : null;
}

function token(value: unknown): string | null {
	const result = text(value, 32)?.toLowerCase() ?? null;
	return result && /^[a-z_]+$/.test(result) ? result : null;
}

export function normalizeReportDomain(value: unknown): string | null {
	const result = text(value, 253)?.toLowerCase().replace(/\.$/, "") ?? null;
	return result && /^[a-z0-9_](?:[a-z0-9_.-]*[a-z0-9])?$/.test(result)
		? result
		: null;
}

function integer(value: unknown, max: number): number | null {
	const result = text(value, 20);
	if (!result || !/^\d+$/.test(result)) {
		return null;
	}
	const parsed = Number(result);
	return Number.isSafeInteger(parsed) && parsed <= max ? parsed : null;
}

const DISPOSITIONS = new Set(["none", "quarantine", "reject"]);

function parseRecord(value: unknown): EmailDmarcReportRecord | null {
	if (!isObject(value) || !isObject(value.row)) {
		return null;
	}
	const row = value.row;
	const evaluated = isObject(row.policy_evaluated) ? row.policy_evaluated : {};
	const identifiers = isObject(value.identifiers) ? value.identifiers : {};
	const auth = isObject(value.auth_results) ? value.auth_results : {};

	const sourceIp = text(row.source_ip, 45);
	const count = integer(row.count, 1_000_000_000);
	const headerFrom = normalizeReportDomain(identifiers.header_from);
	if (!sourceIp || isIP(sourceIp) === 0 || count === null || !headerFrom) {
		return null;
	}
	const disposition = token(evaluated.disposition);

	return {
		sourceIp: sourceIp.toLowerCase(),
		ptr: null,
		count,
		disposition:
			disposition && DISPOSITIONS.has(disposition)
				? (disposition as EmailDmarcReportRecord["disposition"])
				: "none",
		dkim: token(evaluated.dkim) === "pass" ? "pass" : "fail",
		spf: token(evaluated.spf) === "pass" ? "pass" : "fail",
		reasons: list(evaluated.reason)
			.map((reason) => (isObject(reason) ? token(reason.type) : null))
			.filter((reason): reason is string => reason !== null)
			.slice(0, MAX_REASONS),
		headerFrom,
		envelopeFrom: normalizeReportDomain(identifiers.envelope_from),
		dkimResults: list(auth.dkim)
			.slice(0, MAX_AUTH_RESULTS)
			.flatMap((result) => {
				const domain = isObject(result)
					? normalizeReportDomain(result.domain)
					: null;
				if (!isObject(result) || !domain) {
					return [];
				}
				return [
					{
						domain,
						selector: text(result.selector, 63),
						result: token(result.result) ?? "none",
					},
				];
			}),
		spfResults: list(auth.spf)
			.slice(0, MAX_AUTH_RESULTS)
			.flatMap((result) => {
				const domain = isObject(result)
					? normalizeReportDomain(result.domain)
					: null;
				if (!isObject(result) || !domain) {
					return [];
				}
				return [
					{
						domain,
						scope: token(result.scope),
						result: token(result.result) ?? "none",
					},
				];
			}),
	};
}

/** Validates one aggregate report document. Throws on anything malformed. */
export function parseDmarcReportXml(xml: string): ParsedDmarcReport {
	if (Buffer.byteLength(xml) > MAX_DMARC_REPORT_XML_BYTES) {
		throw capError();
	}
	if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) {
		throw new DmarcReportError("Reports with a DTD or entities are refused.");
	}
	let document: unknown;
	try {
		document = parser.parse(xml);
	} catch {
		throw new DmarcReportError("A report is not well-formed XML.");
	}
	const feedback = isObject(document) ? document.feedback : undefined;
	if (!isObject(feedback)) {
		throw new DmarcReportError("A report has no <feedback> element.");
	}
	const metadata = isObject(feedback.report_metadata)
		? feedback.report_metadata
		: {};
	const range = isObject(metadata.date_range) ? metadata.date_range : {};
	const published = isObject(feedback.policy_published)
		? feedback.policy_published
		: {};

	const reporterOrg = text(metadata.org_name);
	const reportId = text(metadata.report_id);
	const begin = integer(range.begin, 32_503_680_000);
	const end = integer(range.end, 32_503_680_000);
	const policyDomain = normalizeReportDomain(published.domain);
	const p = token(published.p);
	if (!reporterOrg || !reportId) {
		throw new DmarcReportError("A report has no reporter or report ID.");
	}
	if (
		begin === null ||
		end === null ||
		end < begin ||
		(end - begin) * 1000 > MAX_REPORT_SPAN_MS
	) {
		throw new DmarcReportError("A report has an invalid date range.");
	}
	if (!policyDomain || !p || !DISPOSITIONS.has(p)) {
		throw new DmarcReportError("A report has no valid published policy.");
	}

	const rawRecords = list(feedback.record);
	if (rawRecords.length === 0) {
		throw new DmarcReportError("A report has no records.");
	}
	if (rawRecords.length > MAX_DMARC_REPORT_RECORDS) {
		throw new DmarcReportError(
			`A report has more than ${MAX_DMARC_REPORT_RECORDS} records.`,
		);
	}
	const records = rawRecords
		.map(parseRecord)
		.filter((record): record is EmailDmarcReportRecord => record !== null);
	if (records.length === 0) {
		throw new DmarcReportError("A report has no valid records.");
	}

	const sp = token(published.sp);
	const pct = integer(published.pct, 100);
	const alignment = (value: unknown) => {
		const mode = token(value);
		return mode === "r" || mode === "s" ? mode : null;
	};
	return {
		reporterOrg,
		reporterEmail: text(metadata.email, 320),
		reportId,
		beginAt: new Date(begin * 1000),
		endAt: new Date(end * 1000),
		policy: {
			domain: policyDomain,
			p,
			sp: sp && DISPOSITIONS.has(sp) ? sp : null,
			pct,
			adkim: alignment(published.adkim),
			aspf: alignment(published.aspf),
		},
		records,
		skippedRecords: rawRecords.length - records.length,
	};
}
