import { describe, expect, test } from "vitest";

import { findExactTimes, findTexts } from "./find-times.js";

const SINCE = Date.parse("2026-01-01T10:20:00.000Z");
const NOW = Date.parse("2026-01-01T10:30:00.000Z");
const find = (text: string) => findExactTimes(text, SINCE, NOW);
const hex = (text: string) => `\\x${Buffer.from(text).toString("hex")}`;
const jwt = (body: object) =>
	`${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(body)).toString("base64url")}.c2ln`;

describe("a time with its minute is found", () => {
	test.each([
		["ISO", '{"at": "2026-01-01T10:25:30.123Z"}'],
		["Postgres", '{"at": "2026-01-01T10:25:30.123456"}'],
		["Postgres with a zone", "2026-01-01 10:25:30+00"],
		["a zone east of UTC", "2026-01-01T12:25:30+02:00"],
		["HTTP", "Thu, 01 Jan 2026 10:25:30 GMT"],
		["seconds", '{"exp":1767263130}'],
		["milliseconds", "cache 1767263130123"],
		["the id of a stream", "last id 1767263130123-0"],
		["microseconds", "1767263130123456"],
		["nanoseconds", "1767263130123456789"],
		["the minute of a rate limit", "limit:203.0.113.7:29454385"],
		["bytes", hex('{"at":1767263130123}')],
		["a JWT", jwt({ iat: 1767263130 })],
		["UUID version 7", "019b7914-93cb-7000-8000-000000000000"],
	])("%s", (_name, text) => {
		expect(find(text)).toHaveLength(1);
	});

	test("in an id that starts with its time", () => {
		const alphabet =
			"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
		let nanoseconds = BigInt(SINCE + 60_123) * 1_000_000n;
		let id = "";
		for (let index = 0; index < 14; index++) {
			id = alphabet[Number(nanoseconds % 62n)] + id;
			nanoseconds /= 62n;
		}
		expect(find(`{"id": "${id}abcdef"}`)).toEqual([`${id}abcdef`]);
	});

	test("in the future, because an expiry tells when it was set", () => {
		expect(find("expires 1767867930")).toHaveLength(1);
	});
});

test.each([
	["a full hour", '{"at": "2026-01-01T10:00:00", "until": 1767265200000}'],
	["a time before the traffic", "2026-01-01T10:19:59.999Z 1767262799"],
	["a number that is no time", "4111111111111111 99999999999 12345678"],
	["a random id", "7c6833c8-00d4-4fab-8a63-835e3dafccf3"],
	[
		"a hash",
		"713bc93d9a0e1301902447c51fb467fe776ee0eb95d7a59923dcb7c4d770d9f3",
	],
])("%s is not found", (_name, text) => {
	expect(find(text)).toEqual([]);
});

test("texts are found as they are, in bytes and in a JWT", () => {
	const wanted = ["203.0.113.7", "other"];
	for (const text of [
		'{"ip":"203.0.113.7"}',
		hex("from 203.0.113.7"),
		jwt({ ip: "203.0.113.7" }),
	]) {
		expect(findTexts(text, wanted)).toEqual(["203.0.113.7"]);
	}
	expect(findTexts("203.0.113.8", wanted)).toEqual([]);
});
