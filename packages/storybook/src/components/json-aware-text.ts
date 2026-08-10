const MAX_SCAN_LENGTH = 200_000;

/**
 * Walk `text` for balanced `{...}` / `[...]` segments that parse as JSON and
 * return a copy with each such segment replaced by its pretty-printed form.
 *
 * Use this on log messages, stored error payloads, and similar free-form
 * strings before rendering inside a `<pre>` so escape sequences (`\n`, `\"`)
 * inside JSON string values come through as real newlines and quotes instead
 * of literal backslash-letter pairs.
 *
 * The scan is linear and bails out on very large inputs.
 */
export function prettyPrintEmbeddedJson(text: string): string {
	if (text.length === 0 || text.length > MAX_SCAN_LENGTH) {
		return text;
	}

	let cursor = 0;
	let out = "";

	while (cursor < text.length) {
		const open = findJsonOpener(text, cursor);
		if (open === -1) {
			out += text.slice(cursor);
			break;
		}

		const end = findBalancedEnd(text, open);
		if (end === -1) {
			out += text.slice(cursor);
			break;
		}

		const candidate = text.slice(open, end + 1);
		let parsed: unknown;
		try {
			parsed = JSON.parse(candidate);
		} catch {
			out += text.slice(cursor, open + 1);
			cursor = open + 1;
			continue;
		}

		if (!isStructuredJson(parsed)) {
			out += text.slice(cursor, end + 1);
			cursor = end + 1;
			continue;
		}

		out += text.slice(cursor, open);
		out += formatJsonValue(parsed, 0);
		cursor = end + 1;
	}

	return out;
}

/**
 * Render a parsed JSON value with indentation, keeping real newlines inside
 * string values instead of re-escaping them as `\n`. The result is not valid
 * JSON — it's a human-readable rendering meant for `<pre>`-style display, so
 * stack traces stored as JSON strings show up across multiple lines.
 */
function formatJsonValue(value: unknown, indent: number): string {
	if (value === null) {
		return "null";
	}
	if (typeof value === "string") {
		return `"${value.replace(/"/g, '\\"')}"`;
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	if (Array.isArray(value)) {
		if (value.length === 0) {
			return "[]";
		}
		const inner = "  ".repeat(indent + 1);
		const outer = "  ".repeat(indent);
		const items = value.map((v) => inner + formatJsonValue(v, indent + 1));
		return `[\n${items.join(",\n")}\n${outer}]`;
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 0) {
			return "{}";
		}
		const inner = "  ".repeat(indent + 1);
		const outer = "  ".repeat(indent);
		const items = entries.map(
			([k, v]) =>
				`${inner}${JSON.stringify(k)}: ${formatJsonValue(v, indent + 1)}`,
		);
		return `{\n${items.join(",\n")}\n${outer}}`;
	}
	return String(value);
}

function findJsonOpener(text: string, from: number): number {
	for (let i = from; i < text.length; i++) {
		const ch = text[i];
		if (ch === "{" || ch === "[") {
			return i;
		}
	}
	return -1;
}

function findBalancedEnd(text: string, start: number): number {
	const opener = text[start];
	const closer = opener === "{" ? "}" : "]";
	let depth = 0;
	let inString = false;
	let escape = false;

	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (escape) {
			escape = false;
			continue;
		}
		if (inString) {
			if (ch === "\\") {
				escape = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
		} else if (ch === opener) {
			depth++;
		} else if (ch === closer) {
			depth--;
			if (depth === 0) {
				return i;
			}
		}
	}
	return -1;
}

function isStructuredJson(value: unknown): boolean {
	if (value === null || typeof value !== "object") {
		return false;
	}
	if (Array.isArray(value)) {
		return value.length > 0;
	}
	return Object.keys(value as Record<string, unknown>).length > 0;
}
