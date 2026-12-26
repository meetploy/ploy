import { isFullHour } from "../../packages/shared/src/request-logs.js";

const HOUR_MS = 60 * 60 * 1000;
/** Longer than anything a request sets a time for, such as a session. */
const FAR_MS = 400 * 24 * HOUR_MS;
const ID_ALPHABET =
	"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Milliseconds since 1970 of an id that starts with its time (`shortid`). */
function timeOfId(id: string): number {
	let nanoseconds = 0n;
	for (const character of id.slice(0, 14)) {
		nanoseconds = nanoseconds * 62n + BigInt(ID_ALPHABET.indexOf(character));
	}
	return Number(nanoseconds / 1_000_000n);
}

function timeOfText(text: string): number {
	const iso = text.replace(" ", "T").replace(/[+-]00(?::?00)?$/, "Z");
	return Date.parse(/(?:Z|[+-]\d\d(?::?\d\d)?)$/.test(iso) ? iso : `${iso}Z`);
}

interface Format {
	pattern: RegExp;
	/** In milliseconds since 1970. */
	time: (match: string) => number;
	/** The format has no fraction of a second, or not even seconds. */
	precisionMs?: number;
	/** Says when something was made, so it cannot lie in the future. */
	pastOnly?: true;
}

const number = (digits: number) =>
	new RegExp(`(?<![\\w.])\\d{${digits}}(?!\\w)`, "g");

const FORMATS: Format[] = [
	{
		pattern:
			/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d(?::?\d\d)?)?/g,
		time: timeOfText,
	},
	{
		pattern: /\w{3}, \d\d \w{3} \d{4} \d\d:\d\d:\d\d GMT/g,
		time: (match) => Date.parse(match),
		precisionMs: 1000,
	},
	// Minutes, as rate limits count them.
	{
		pattern: number(8),
		time: (match) => Number(match) * 60_000,
		precisionMs: 60_000,
		pastOnly: true,
	},
	{
		pattern: number(10),
		time: (match) => Number(match) * 1000,
		precisionMs: 1000,
	},
	{ pattern: number(13), time: Number },
	{ pattern: number(16), time: (match) => Number(match) / 1000 },
	{ pattern: number(19), time: (match) => Number(match) / 1_000_000 },
	{
		pattern: /(?<![0-9A-Za-z])[0-9A-Za-z]{20}(?![0-9A-Za-z])/g,
		time: timeOfId,
		pastOnly: true,
	},
	// UUID version 7.
	{
		pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-/g,
		time: (match) => parseInt(match.slice(0, 13).replace("-", ""), 16),
		pastOnly: true,
	},
];

/** The text, and what is readable in it as hex (`bytea`) or base64 (JWT). */
function* readings(text: string): Generator<string> {
	yield text;
	for (const [, hex] of text.matchAll(/\\x((?:[0-9a-f]{2}){4,})/g)) {
		yield Buffer.from(hex, "hex").toString("latin1");
	}
	for (const [encoded] of text.matchAll(/(?<![\w-])eyJ[\w-]{8,}/g)) {
		yield Buffer.from(encoded, "base64url").toString("latin1");
	}
}

/**
 * Every time in the text that lies after `since` and tells more than the full
 * hour, written in any way Ploy writes times: as text, as a number, or in an
 * id. A time in the future counts too, because an expiry tells when it was set.
 */
export function findExactTimes(
	text: string,
	since: number,
	now = Date.now(),
): string[] {
	const found = new Set<string>();
	for (const reading of readings(text)) {
		for (const { pattern, time, precisionMs = 1, pastOnly } of FORMATS) {
			for (const [match] of reading.matchAll(pattern)) {
				const at = time(match);
				const until = pastOnly ? now : now + FAR_MS;
				if (
					at + precisionMs > since &&
					at <= until &&
					!isFullHour(new Date(at))
				) {
					found.add(match);
				}
			}
		}
	}
	return [...found];
}

/** Which of the texts occur, also as hex or in a JWT. */
export function findTexts(text: string, wanted: string[]): string[] {
	const all = [...readings(text)];
	return wanted.filter((entry) =>
		all.some((reading) => reading.includes(entry)),
	);
}
