import {
	clampTtl,
	normalizeHostname,
	toRelativeName,
	type DnsRecordCandidate,
} from "./records.js";

interface Token {
	value: string;
	quoted: boolean;
}

interface LogicalLine {
	tokens: Token[];
	/** The line started with whitespace, so it inherits the previous owner. */
	inheritsOwner: boolean;
	line: number;
}

export interface ZoneFileParseResult {
	records: DnsRecordCandidate[];
	warnings: string[];
}

const DNS_CLASSES = new Set(["IN", "CH", "HS", "CS", "ANY"]);
const TTL_PATTERN = /^(\d+[smhdw]?)+$/i;
const TTL_UNITS: Record<string, number> = {
	s: 1,
	m: 60,
	h: 3600,
	d: 86400,
	w: 604800,
};

export function parseTtl(value: string): number | null {
	if (!TTL_PATTERN.test(value)) {
		return null;
	}
	let total = 0;
	for (const [, amount, unit] of value.matchAll(/(\d+)([smhdw]?)/gi)) {
		total += Number(amount) * (unit ? TTL_UNITS[unit.toLowerCase()] : 1);
	}
	return total;
}

function readEscape(text: string, index: number): [string, number] {
	const digits = text.slice(index + 1, index + 4);
	if (/^\d{3}$/.test(digits)) {
		return [String.fromCharCode(Number(digits)), index + 4];
	}
	return [text[index + 1] ?? "", index + 2];
}

/**
 * Split a zone file into logical lines: comments stripped, parenthesised
 * continuations joined, quoted strings kept as single tokens.
 */
function tokenize(text: string): LogicalLine[] {
	const lines: LogicalLine[] = [];
	let tokens: Token[] = [];
	let current = "";
	let hasCurrent = false;
	let quoted = false;
	let inQuotes = false;
	let depth = 0;
	let lineNumber = 1;
	let startLine = 1;
	let atLineStart = true;
	let inheritsOwner = false;

	const flushToken = () => {
		if (hasCurrent) {
			tokens.push({ value: current, quoted });
		}
		current = "";
		hasCurrent = false;
		quoted = false;
	};
	const flushLine = () => {
		flushToken();
		if (tokens.length > 0) {
			lines.push({ tokens, inheritsOwner, line: startLine });
		}
		tokens = [];
	};

	let i = 0;
	while (i < text.length) {
		const char = text[i];

		if (atLineStart && depth === 0 && !inQuotes) {
			atLineStart = false;
			startLine = lineNumber;
			inheritsOwner = char === " " || char === "\t";
		}

		if (inQuotes) {
			if (char === "\\") {
				const [escaped, next] = readEscape(text, i);
				current += escaped;
				i = next;
				continue;
			}
			if (char === '"') {
				inQuotes = false;
				flushToken();
			} else {
				if (char === "\n") {
					lineNumber++;
				}
				current += char;
			}
			i++;
			continue;
		}

		if (char === ";") {
			while (i < text.length && text[i] !== "\n") {
				i++;
			}
			continue;
		}

		if (char === '"') {
			flushToken();
			inQuotes = true;
			quoted = true;
			hasCurrent = true;
			i++;
			continue;
		}

		if (char === "(" || char === ")") {
			flushToken();
			depth = Math.max(0, depth + (char === "(" ? 1 : -1));
			i++;
			continue;
		}

		if (char === "\n") {
			lineNumber++;
			if (depth === 0) {
				flushLine();
				atLineStart = true;
			} else {
				flushToken();
			}
			i++;
			continue;
		}

		if (char === " " || char === "\t" || char === "\r") {
			flushToken();
			i++;
			continue;
		}

		if (char === "\\") {
			const [escaped, next] = readEscape(text, i);
			current += escaped;
			hasCurrent = true;
			i = next;
			continue;
		}

		current += char;
		hasCurrent = true;
		i++;
	}
	flushLine();
	return lines;
}

/** Resolve a (possibly relative) zone-file name against the origin. */
function absolutize(name: string, origin: string): string {
	if (name === "@") {
		return origin;
	}
	if (name.endsWith(".")) {
		return name.toLowerCase();
	}
	return `${name.toLowerCase()}.${origin}`;
}

function targetName(token: Token | undefined, origin: string): string | null {
	if (!token || !token.value) {
		return null;
	}
	if (token.value === ".") {
		return ".";
	}
	return normalizeHostname(absolutize(token.value, origin));
}

/**
 * Parse a BIND-format zone file for `zone` into importable records. Apex NS and
 * SOA records are skipped (Ploy serves its own), as are names outside the zone
 * and record types Ploy does not host. Each skipped line produces a warning.
 */
export function parseZoneFile(text: string, zone: string): ZoneFileParseResult {
	const apex = `${normalizeHostname(zone)}.`;
	const records: DnsRecordCandidate[] = [];
	const warnings: string[] = [];
	let origin = apex;
	let defaultTtl: number | null = null;
	let lastTtl: number | null = null;
	let lastOwner: string | null = null;

	for (const { tokens, inheritsOwner, line } of tokenize(text)) {
		const first = tokens[0];
		if (!first.quoted && first.value.startsWith("$") && !inheritsOwner) {
			const directive = first.value.toUpperCase();
			const argument = tokens[1]?.value;
			if (directive === "$ORIGIN" && argument) {
				origin = absolutize(argument, origin);
			} else if (directive === "$TTL" && argument) {
				defaultTtl = parseTtl(argument);
				if (defaultTtl === null) {
					warnings.push(`Line ${line}: invalid $TTL "${argument}"`);
				}
			} else {
				warnings.push(`Line ${line}: ${directive} is not supported`);
			}
			continue;
		}

		const rest = [...tokens];
		let owner: string | null;
		if (inheritsOwner) {
			owner = lastOwner;
		} else {
			owner = absolutize(rest.shift()?.value ?? "@", origin);
		}
		if (!owner) {
			warnings.push(`Line ${line}: record has no owner name`);
			continue;
		}
		lastOwner = owner;

		let explicitTtl: number | null = null;
		let recordClass = "IN";
		for (let k = 0; k < 2 && rest.length > 0; k++) {
			const value = rest[0].value;
			const upper = value.toUpperCase();
			if (DNS_CLASSES.has(upper)) {
				recordClass = upper;
				rest.shift();
			} else if (explicitTtl === null && parseTtl(value) !== null) {
				explicitTtl = parseTtl(value);
				rest.shift();
			} else {
				break;
			}
		}

		const typeToken = rest.shift();
		if (!typeToken) {
			warnings.push(`Line ${line}: missing record type`);
			continue;
		}
		const type = typeToken.value.toUpperCase();
		const rdata = rest;

		if (explicitTtl !== null) {
			lastTtl = explicitTtl;
		}
		const ttl = clampTtl(explicitTtl ?? defaultTtl ?? lastTtl);

		if (recordClass !== "IN") {
			warnings.push(`Line ${line}: class ${recordClass} is not supported`);
			continue;
		}

		const name = toRelativeName(owner, apex);
		if (name === null) {
			warnings.push(
				`Line ${line}: ${normalizeHostname(owner)} is outside ${normalizeHostname(zone)}`,
			);
			continue;
		}
		if (name.split(".").includes("*")) {
			warnings.push(`Line ${line}: wildcard records are not supported`);
			continue;
		}

		const record = toCandidate(name, type, rdata, ttl, origin);
		if (record === "skip") {
			continue;
		}
		if (typeof record === "string") {
			warnings.push(`Line ${line}: ${record}`);
			continue;
		}
		records.push(record);
	}

	return { records, warnings };
}

function toCandidate(
	name: string,
	type: string,
	rdata: Token[],
	ttl: number,
	origin: string,
): DnsRecordCandidate | string | "skip" {
	const base = { name, ttl, priority: null };
	const first = rdata[0]?.value;
	switch (type) {
		case "SOA":
			return "skip";
		case "NS": {
			if (name === "@") {
				return "skip";
			}
			const target = targetName(rdata[0], origin);
			return target
				? { ...base, type: "ns", content: target }
				: "NS record has no target";
		}
		case "A":
		case "AAAA":
			return first
				? {
						...base,
						type: type === "A" ? "a" : "aaaa",
						content: first.toLowerCase(),
					}
				: `${type} record has no address`;
		case "CNAME": {
			const target = targetName(rdata[0], origin);
			return target
				? { ...base, type: "cname", content: target }
				: "CNAME record has no target";
		}
		case "MX": {
			const priority = Number(first);
			const target = targetName(rdata[1], origin);
			if (!Number.isInteger(priority) || !target) {
				return "MX record needs a priority and a mail server";
			}
			return { ...base, type: "mx", content: target, priority };
		}
		case "TXT": {
			if (rdata.length === 0) {
				return "TXT record has no value";
			}
			return {
				...base,
				type: "txt",
				content: rdata.map((token) => token.value).join(""),
			};
		}
		case "CAA": {
			const [flags, tag, value] = rdata;
			if (!flags || !tag || !value || !/^\d+$/.test(flags.value)) {
				return "CAA record needs flags, tag and value";
			}
			return {
				...base,
				type: "caa",
				content: `${flags.value} ${tag.value.toLowerCase()} ${value.value}`,
			};
		}
		case "SRV": {
			const [priority, weight, port] = rdata.map((token) => token.value);
			const target = targetName(rdata[3], origin);
			if (
				![priority, weight, port].every((part) => /^\d+$/.test(part ?? "")) ||
				!target
			) {
				return "SRV record needs priority, weight, port and target";
			}
			return {
				...base,
				type: "srv",
				content: `${priority} ${weight} ${port} ${target}`,
				priority: Number(priority),
			};
		}
		default:
			return `${type} records are not supported`;
	}
}
