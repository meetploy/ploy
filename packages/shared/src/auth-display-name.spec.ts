import { describe, expect, it } from "vitest";

import { authAppName, normalizeAuthDisplayName } from "./auth-display-name.js";

const FAMILY = "👨‍👩‍👧‍👦";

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

describe("authAppName", () => {
	it("is the display name when one is set", () => {
		expect(authAppName("Acme", "acme-production")).toBe("Acme");
	});

	it.each([undefined, null, "", " "])("is the project name for %j", (value) => {
		expect(authAppName(value, "acme-production")).toBe("acme-production");
	});

	it("is the project name for a stored value the rules refuse", () => {
		for (const value of ["<b>Acme</b>", "Acme\nShop", "{{link}}", "www.x"]) {
			expect(authAppName(value, "acme-production")).toBe("acme-production");
		}
	});
});
