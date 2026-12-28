import { describe, expect, it } from "vitest";

import { authAppName, normalizeAuthDisplayName } from "./auth-display-name.js";

const FAMILY = "👨‍👩‍👧‍👦";

const MARKUP_ERROR =
	"The display name cannot contain <, >, @, =?, \\, ://, {{ or }}";
const LINK_ERROR =
	"The display name cannot look like a web address or phone number, because mail programs turn those into links. Write Example instead of example.com";
const HIDDEN_ERROR =
	"The display name must be a single line without invisible characters";

describe("normalizeAuthDisplayName", () => {
	it.each([
		["plain", "Acme"],
		["words and digits", "Acme Studio 2024"],
		["ampersand, apostrophe, dot and hyphen", "Acme & Son's St. Co-op Inc."],
		["version number", "Acme 2.0"],
		["single initials", "A.C.M.E."],
		["double quotes", 'The "Acme" Shop'],
		["accents", "Café Zoë"],
		["combining accent", "Cafe\u0301"],
		["Japanese", "アクメ商店"],
		["Arabic", "متجر"],
		["Hebrew", "חנות"],
		["Hindi", "दुकान"],
		["Thai", "ร้านค้า"],
		["Burmese", "မြွှေ့"],
		["emoji", "Acme 🚀"],
		["emoji with variation selector", "Acme ❤️"],
		["joined emoji", `Acme ${FAMILY}`],
		["joined emoji with skin tone", "Acme 👩🏽‍🚀"],
		["flag", "Acme 🇳🇴"],
		["rainbow flag", "Acme 🏳️‍🌈"],
		[
			"regional flag",
			"Acme 🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}",
		],
		["keycap", "Acme 1️⃣"],
		["one character", "A"],
		["60 characters", "a".repeat(60)],
		["60 joined emoji", FAMILY.repeat(60)],
	])("keeps %s", (_kind, value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({ ok: true, name: value });
	});

	it("trims and writes every kind of space as a plain one", () => {
		expect(normalizeAuthDisplayName("  Acme\u00a0\u3000Shop \n")).toEqual({
			ok: true,
			name: "Acme Shop",
		});
	});

	it.each([null, "", "   "])("clears %j", (value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({ ok: true, name: null });
	});

	it.each([
		["61 characters", "a".repeat(61)],
		["61 joined emoji", FAMILY.repeat(61)],
		["a pile of combining marks", `A${"\u0301".repeat(40)}`],
		["line feed", "Acme\nShop"],
		["carriage return", "Acme\rShop"],
		["line separator", "Acme\u2028Shop"],
		["paragraph separator", "Acme\u2029Shop"],
		["next line", "Acme\u0085Shop"],
		["tab", "Acme\tShop"],
		["null", "Acme\0"],
		["escape", "Acme\u001b[1m"],
		["zero-width space", "Ac\u200bme"],
		["only a zero-width space", "\u200b"],
		["zero-width joiner between letters", "Ac\u200dme"],
		["zero-width non-joiner", "Ac\u200cme"],
		["dangling joiner after an emoji", "Acme 🚀\u200d"],
		["variation selector after a letter", "A\ufe0fcme"],
		["tag characters after a letter", "Acme\u{E0067}\u{E0062}"],
		["word joiner", "Ac\u2060me"],
		["byte order mark", "Ac\ufeffme"],
		["soft hyphen", "Ac\u00adme"],
		["Hangul filler", "\u3164"],
		["Braille blank", "\u2800"],
		["right-to-left override", "Acme \u202eemca"],
		["left-to-right mark", "Acme\u200e"],
		["isolate", "Acme \u2066x\u2069"],
		["lone high surrogate", "Acme \ud83d"],
		["lone low surrogate", "\ude80 Acme"],
		["less-than", "Acme <b"],
		["greater-than", "Acme > b"],
		["at sign", "Acme @ home"],
		["scheme", "https://acme"],
		["opening placeholder", "Acme {{link"],
		["closing placeholder", "Acme link}}"],
		["www", "www.acme"],
		["WWW", "Acme WWW.x"],
		["domain", "Acme.com"],
		["domain in other letters", "пример.рф"],
		["domain with a path", "acme.example/login"],
		["domain in a sentence", "Acme (shop.acme.example)"],
		["IP address", "Acme 192.0.2.1"],
		["mailto", "mailto:acme"],
		["phone number", "Acme +1 (555) 010-0123"],
	])("refuses %s", (_kind, value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({
			ok: false,
			error: expect.stringMatching(/^The display name /) as unknown,
		});
	});
});

describe("markup in a display name", () => {
	it.each([
		["an encoded word", "=?utf-8?q?Acme?="],
		["the start of an encoded word", "Acme =? Shop"],
		["a backslash", "Acme \\ Shop"],
		["a full-width start of an encoded word", "Acme ＝？ Shop"],
		["a full-width backslash", "Acme ＼ Shop"],
		["full-width angle brackets", "＜Acme＞"],
		["small angle brackets", "﹤Acme﹥"],
		["a full-width at sign", "Acme ＠ home"],
		["a full-width scheme", "acme：／／shop"],
		["full-width placeholders", "｛｛link｝｝"],
		["a less-than sign with a combining mark", "Acme <\u0338"],
	])("refuses %s", (_kind, value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({
			ok: false,
			error: MARKUP_ERROR,
		});
	});

	it.each([
		"Who = Acme?",
		"Acme?",
		"1+1=2",
		"Rock/Pop",
		"{Acme}",
		"《Acme》",
		"Ａｃｍｅ！",
	])("keeps %s", (value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({ ok: true, name: value });
	});
});

describe("links in a display name", () => {
	it.each([
		["full-width domain", "Ａｃｍｅ．ｃｏｍ"],
		["domain with a full-width dot", "acme．com"],
		["domain with an ideographic full stop", "acme。com"],
		["domain with a half-width ideographic full stop", "acme｡com"],
		["domain with a one dot leader", "acme․com"],
		["domain in styled letters", "acme.𝐜𝐨𝐦"],
		["domain with a trade mark sign", "acme™.com"],
		["full-width www", "ｗｗｗ．acme"],
		["full-width IP address", "１９２．０．２．１"],
		["full-width mailto", "ｍａｉｌｔｏ：acme"],
		["scheme as the only word", "tel:911"],
		["scheme as a later word", "Acme tel:911"],
		["scheme in capitals", "Acme TEL:911"],
		["scheme after a bracket", "Acme (sms:911)"],
		["scheme after a hyphen", "Acme-file:x"],
		["scheme after a digit", "Acme 1tel:911"],
		["scheme after letters of another script", "電話tel:110"],
		["https without slashes", "https:acme"],
	])("refuses a %s", (_kind, value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({
			ok: false,
			error: LINK_ERROR,
		});
	});

	it.each([
		"030/1234567",
		"+49 30 1234567",
		"+49 (0)30 1234567",
		"0049 30 1234567",
		"030 1234567",
		"030-123-4567",
		"(030) 123 45 67",
		"555.010.0123",
		"5550100",
		"０３０／１２３４５６７",
		"＋４９ ３０ １２３４５６７",
		"030–123–4567",
		"030—123—4567",
		"030−123−4567",
		"030‑123‑4567",
		"030－123－4567",
		"+2025/2026",
		"+ (2025-2026",
		"030 2025/2026",
		"2025/2026 030",
		"2025/2026-1",
		"2025 2026",
		"2025.2026",
		"20252026",
		"2026/2025",
		"2025/2025",
		"1234/5678",
		"2025/3026",
	])("refuses the phone number %s", (value) => {
		for (const name of [value, `Acme ${value}`, `${value} Acme`]) {
			expect(normalizeAuthDisplayName(name), name).toEqual({
				ok: false,
				error: LINK_ERROR,
			});
		}
	});

	it.each([
		"Hotel:Nord",
		"HOTEL:NORD",
		"Hôtel:Nord",
		"Ho\u0302tel:Nord",
		"Hotel：Nord",
		"Motel:One",
		"Profile:One",
		"Prisms:Two",
		"Tel: Nord",
	])("keeps %s, which only ends like a scheme", (value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({ ok: true, name: value });
	});

	it.each([
		"Season 2025/2026",
		"Season (2025/2026)",
		"2025/2026",
		"Season 2025/26",
		"Season 2025-2026",
		"Season 2025 / 2026",
		"Season 2025–2026",
		"Season 2025 — 2026",
		"Season 2025－2026",
		"Season ２０２５／２０２６",
		"Archive 1999-2024 Acme",
		"1998/1999 and 2025/2026",
	])("keeps the years in %s", (value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({ ok: true, name: value });
	});

	it.each([
		"Ａｃｍｅ Ｓｈｏｐ",
		"モーニング娘。",
		"Acme – Shop",
		"Acme… Shop",
		"Acme Inc.™",
		"Acme Inc.℠",
		"Acme™",
		"㈱アクメ",
		"Louis Ⅱ",
	])("stores %s as it was typed", (value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({ ok: true, name: value });
	});
});

describe("invisible joiners in a display name", () => {
	it.each([
		["Persian", "فروشگاه\u200cها"],
		["Sinhala", "ශ\u0dca\u200dරී"],
		["Bengali", "র\u200d\u09cdযাম"],
	])("refuses a %s name that needs one", (_language, value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({
			ok: false,
			error: HIDDEN_ERROR,
		});
	});

	it.each([
		["Persian", "فروشگاه"],
		["Sinhala", "වෙළඳසැල"],
		["Bengali", "দোকান"],
	])("keeps a %s name without one", (_language, value) => {
		expect(normalizeAuthDisplayName(value)).toEqual({ ok: true, name: value });
	});
});

describe("authAppName", () => {
	it("is the display name when one is set", () => {
		for (const value of ["Acme", "Hotel:Nord", "Season 2025/2026"]) {
			expect(authAppName(value, "acme-production")).toBe(value);
		}
	});

	it.each([undefined, null, "", " "])("is the project name for %j", (value) => {
		expect(authAppName(value, "acme-production")).toBe("acme-production");
	});

	it("is the project name for a stored value the rules refuse", () => {
		for (const value of [
			"<b>Acme</b>",
			"Acme\nShop",
			"{{link}}",
			"www.x",
			"=?utf-8?q?Acme?=",
			"Acme \\ Shop",
			"acme．com",
		]) {
			expect(authAppName(value, "acme-production")).toBe("acme-production");
		}
	});
});
