/** The optional name a project's auth pages and emails show to its users. */

/** Longest display name, in characters as a reader counts them. */
export const AUTH_DISPLAY_NAME_MAX_LENGTH = 60;

/** Joined emoji take up to 15 code units per character. */
const MAX_CODE_UNITS = AUTH_DISPLAY_NAME_MAX_LENGTH * 16;

/** Emoji whose joiners, variation selectors and tags are part of the emoji. */
const EMOJI =
	/[#*0-9]\uFE0F\u20E3|\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*/gu;

/** Control, format, unassigned, line-breaking and blank characters. */
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;

const STACKED_MARKS = /\p{M}{10}/u;

/** Markup, addresses, placeholders and the start of a mail encoded word. */
const MARKUP = /[<>@\\]|=\?|:\/\/|\{\{|\}\}/;

/** Text mail programs link: domains, IP addresses, schemes that start a word. */
const LINK =
	/\bwww\.\S|[^\s.]\.\p{L}[\p{L}\p{M}]|\d+(?:\.\d+){3}|(?:^|\P{Script=Latin})(?:mailto|tel|sms|file|https?):\S/iu;

/** Seven or more digits, with the marks phone numbers are written with. */
const DIGIT_RUN = /(?:\+[\s(]*)?\d(?:[\s().+/-]*\d){6,}/g;

const YEAR_RANGE = /^((?:19|20)\d{2}) ?[/-] ?((?:19|20)\d{2})$/;

/**
 * The name as a reader sees it, for the checks only: full-width and styled
 * characters, dots and dashes as plain ones. ™ and ℠ are signs, not letters.
 */
function asRead(name: string): string {
	return name
		.replace(/[^™℠]+/gu, (part) => part.normalize("NFKC"))
		.replace(/。/g, ".")
		.replace(/\p{Dash}/gu, "-");
}

function hasPhoneNumber(text: string): boolean {
	return (text.match(DIGIT_RUN) ?? []).some((run) => {
		const years = YEAR_RANGE.exec(run);
		return !years || years[1] >= years[2];
	});
}

export type AuthDisplayNameResult =
	| { ok: true; name: string | null }
	| { ok: false; error: string };

function characterCount(value: string): number {
	return [...new Intl.Segmenter("en").segment(value)].length;
}

/**
 * The display name to store: trimmed, with plain spaces, or null when empty.
 * Refuses anything but a single-line plain name.
 */
export function normalizeAuthDisplayName(
	input: string | null,
): AuthDisplayNameResult {
	const name = (input ?? "").trim().replace(/\p{Zs}+/gu, " ");
	if (!name) {
		return { ok: true, name: null };
	}
	if (
		name.length > MAX_CODE_UNITS ||
		STACKED_MARKS.test(name) ||
		characterCount(name) > AUTH_DISPLAY_NAME_MAX_LENGTH
	) {
		return {
			ok: false,
			error: `The display name can have at most ${AUTH_DISPLAY_NAME_MAX_LENGTH} characters`,
		};
	}
	if (HIDDEN.test(name.replace(EMOJI, "x"))) {
		return {
			ok: false,
			error:
				"The display name must be a single line without invisible characters",
		};
	}
	const read = asRead(name);
	if (MARKUP.test(name) || MARKUP.test(read)) {
		return {
			ok: false,
			error: "The display name cannot contain <, >, @, =?, \\, ://, {{ or }}",
		};
	}
	if (LINK.test(read) || hasPhoneNumber(read)) {
		return {
			ok: false,
			error:
				"The display name cannot look like a web address or phone number, because mail programs turn those into links. Write Example instead of example.com",
		};
	}
	return { ok: true, name };
}

/**
 * The name a project's auth pages, emails and passkey prompts show: its
 * display name, or the project's name without a valid one.
 */
export function authAppName(
	displayName: string | null | undefined,
	projectName: string,
): string {
	const result = normalizeAuthDisplayName(displayName ?? null);
	return (result.ok && result.name) || projectName;
}
