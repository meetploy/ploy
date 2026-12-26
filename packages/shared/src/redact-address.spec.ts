import { describe, expect, it } from "vitest";

import {
	isSensitiveParameterName,
	redactAddress,
	redactAddressesInText,
	redactOrigin,
	redactUncaughtErrorLog,
} from "./redact-address.js";

describe("isSensitiveParameterName", () => {
	it.each([
		// Every word of the list on its own.
		"password",
		"passwd",
		"pass",
		"pwd",
		"token",
		"secret",
		"key",
		"apikey",
		"auth",
		"authorization",
		"code",
		"otp",
		"pin",
		"jwt",
		"session",
		"signature",
		"sig",
		"credential",
		"email",
		// As a word in a name, in every way to write one.
		"newPassword",
		"access_token",
		"X-Amz-Signature",
		"X-Amz-Credential",
		"client_secret",
		"api_key",
		"apiKey",
		"APIKey",
		"APIkey",
		"IDToken",
		"JWTToken",
		"TOKENvalue",
		"PASSWORD",
		"Email",
		"referralCode",
		"KeyWords",
		"user[email]",
		"user.password",
		"new password",
		"new+password",
		"password2",
		"otp1",
		"oauth2_code",
		"pass%77ord",
		"p%61ss",
		"user%5Bpassword%5D",
		"ｔｏｋｅｎ",
		// Written together with a word of the list at the end.
		"projectkey",
		"PROJECTKEY",
		"accesstoken",
		"clientsecret",
		"userpassword",
		"useremail",
		"zipcode",
		"smspin",
		"smsotp",
		"oauth",
		"my_projectkey",
		"jsessionid",
		"PHPSESSID",
		"emailaddress",
		"awscredentials",
	])("%s is sensitive", (name) => {
		expect(isSensitiveParameterName(name)).toBe(true);
	});

	it.each([
		"keyword",
		"KEYWORD",
		"passage",
		"encode",
		"monkey",
		"Monkey",
		"pinned",
		"donkey",
		"turkey",
		"hockey",
		"decode",
		"urlEncode",
		"unicode",
		"spin",
		"Spin",
		"compass",
		"bypass",
		"author",
		"authority",
		"codec",
		"passenger",
		"tokenize",
		"secretary",
		"design",
		"signal",
		"assigned",
		"utm_source",
		"page",
		"q",
		"",
		"café",
	])("%s is not sensitive", (name) => {
		expect(isSensitiveParameterName(name)).toBe(false);
	});
});

const HOST = "https://app.example.test";

describe("redactAddress", () => {
	it.each([
		[
			"/login?email=a%40b.test&password=hunter2&next=1",
			"/login?email=REDACTED&password=REDACTED&next=1",
		],
		[
			"/x?referralCode=R1&projectkey=k1&key=k2&token=t&api_key=k3",
			"/x?referralCode=REDACTED&projectkey=REDACTED&key=REDACTED&token=REDACTED&api_key=REDACTED",
		],
		// repeated, empty, without a value
		["/x?token=a&page=1&token=b", "/x?token=REDACTED&page=1&token=REDACTED"],
		["/x?token=&page=", "/x?token=REDACTED&page="],
		["/x?token&page", "/x?token&page"],
		["/x?&&token=a&", "/x?&&token=REDACTED&"],
		// encoded names
		["/x?pass%77ord=hunter2", "/x?pass%77ord=REDACTED"],
		["/x?pass%2577ord=hunter2", "/x?pass%2577ord=REDACTED"],
		["/x?a%26token=hunter2", "/x?a%26token=REDACTED"],
		// `=`, `+`, broken percent signs and separators in a value
		["/x?token=a=b==&q=a=b", "/x?token=REDACTED&q=a=b"],
		["/x?password=my+pass+word&q=my+word", "/x?password=REDACTED&q=my+word"],
		["/x?token=100%&q=100%", "/x?token=REDACTED&q=100%"],
		["/x?token=ab;cd=ef&page=2", "/x?token=REDACTED&page=2"],
		["/x?a=1;token=abc", "/x?a=1;token=REDACTED"],
		["/x?a=1?token=abc", "/x?a=1?token=REDACTED"],
		// without an `=` that is readable at first
		["/x?token%3Dabc", "/x?token%3DREDACTED"],
	])("%s", (address, expected) => {
		expect(redactAddress(address)).toBe(expected);
		expect(redactAddress(HOST + address)).toBe(HOST + expected);
	});

	it.each([
		"/",
		"",
		"null",
		HOST,
		`${HOST}/`,
		"/a/b.html",
		"/@scope/pkg?tab=readme",
		"//name",
		"//name@x/y?q=1",
		"/x?q=a%20b+c&sort=-created_at&filter[state]=open&ids=1,2,3",
		"/x?q=%E2%9C%93&bad=%zz&bad=%",
		"/x?keyword=a&passage=b&encode=c&monkey=d&pinned=e",
		"/x?a=1;b=2&c=%3B%26%3D",
		"/x?color=%23ff0000&lang=C%23",
		"/x?next=%2Flist%3Fpage%3D2%26sort%3Dname",
		"/x?next=/token/list?page=2",
		"/x?url=https%3A%2F%2Fcdn.example.test%2F%40scope%2Fa.png%3Fw%3D64",
		"/_next/image?url=%2Flogo.png&w=64&q=75",
		`${HOST}:8443/x?q=1`,
		`${HOST}/token/abc/reset`,
	])("leaves %j as it is", (address) => {
		expect(redactAddress(address)).toBe(address);
	});

	it("keeps a path that starts with two slashes", () => {
		expect(redactAddress("//name?email=a@b.test&x=1")).toBe(
			"//name?email=REDACTED&x=1",
		);
		expect(redactAddress(`${HOST}//name?email=a@b.test`)).toBe(
			`${HOST}//name?email=REDACTED`,
		);
	});

	it.each([
		["https://user:pw@app.example.test/x?q=1", `${HOST}/x?q=1`],
		["https://user@app.example.test", HOST],
		["https://us@er:p@w@app.example.test/", `${HOST}/`],
		["https:user:pw@app.example.test/", "https:app.example.test/"],
		["ftp://user:pw@files.example.test/a", "ftp://files.example.test/a"],
		[`${HOST}/x?q=1#access_token=abc`, `${HOST}/x?q=1`],
		[`${HOST}/x#a?token=abc`, `${HOST}/x`],
		["/x#secret", "/x"],
	])("drops a login and a fragment: %s", (address, expected) => {
		expect(redactAddress(address)).toBe(expected);
	});

	it.each([
		[
			`next=${encodeURIComponent(`${HOST}/cb?page=2&token=abc&x=1`)}&y=2`,
			`next=${encodeURIComponent(`${HOST}/cb?page=2&token=REDACTED&x=1`)}&y=2`,
		],
		["next=/cb?token=abc", "next=/cb?token=REDACTED"],
		[
			"next=%2Fcb%3fq%3da%20b%26code%3d1",
			"next=%2Fcb%3fq%3da%20b%26code%3dREDACTED",
		],
		[
			`next=${encodeURIComponent("https://u:p&q@h.test/a?b=1#frag")}`,
			`next=${encodeURIComponent("https://h.test/a?b=1")}`,
		],
		[
			`a=${encodeURIComponent(`/one?b=${encodeURIComponent("/two?email=x@y.test&c=3")}&d=4`)}`,
			`a=${encodeURIComponent(`/one?b=${encodeURIComponent("/two?email=REDACTED&c=3")}&d=4`)}`,
		],
		["state=page%3D1%26token%3Dabc", "state=page%3D1%26token%3DREDACTED"],
		["next=%2F%23access_token%3Dabc", "next=%2F"],
	])("looks into a value that is an address: %s", (query, expected) => {
		expect(redactAddress(`/x?${query}`)).toBe(`/x?${expected}`);
	});

	it("hides the whole query when a name cannot be read", () => {
		for (const query of ["pass%7=hunter2&q=1", "q=1&%zz=hunter2", "%ff=x"]) {
			expect(redactAddress(`/x?${query}`)).toBe("/x?REDACTED");
		}
	});

	it("hides a value that is encoded too often to look into", () => {
		let value = "/cb?token=hunter2";
		for (let layer = 0; layer < 10; layer++) {
			value = encodeURIComponent(value);
		}
		expect(redactAddress(`/x?next=${value}&q=1`)).toBe("/x?next=REDACTED&q=1");
	});

	it.each([
		"https://user:pa/ss@app.example.test/",
		"https://user:pa?ss@app.example.test/",
		"https://user:pa#ss@app.example.test/",
	])("hides an address whose login has no clear end: %s", (address) => {
		expect(redactAddress(address)).toBe("REDACTED");
		expect(redactOrigin(address)).toBe("REDACTED");
	});

	it("finds a name the URL parser would put together", () => {
		expect(redactAddress(`${HOST}/x?to\nken=abc`)).toBe(
			`${HOST}/x?token=REDACTED`,
		);
	});

	it("stays fast on very long queries", () => {
		const size = 200_000;
		const queries = [
			"a=1&".repeat(size / 4) + "token=hunter2",
			`q=${"=".repeat(size)}`,
			`q=${"%25".repeat(size / 3)}`,
			`q=${"%3Dhttps%3A".repeat(size / 11)}@`,
			`q=@${"%2F".repeat(size / 3)}`,
			`${"aB".repeat(size / 2)}=1`,
			`token=${"x".repeat(size)}`,
			`q=${"https:".repeat(size / 6)}@`,
			`q=${"a%3Fb%3D".repeat(size / 8)}token%3Dhunter2`,
		];
		const started = performance.now();
		for (const query of queries) {
			expect(redactAddress(`/x?${query}`)).not.toContain("hunter2");
		}
		expect(performance.now() - started).toBeLessThan(5000);
	});

	it("never throws, never shows a sensitive value and is stable", () => {
		let seed = 1;
		const random = (max: number) => {
			seed = (seed * 48271) % 2147483647;
			return seed % max;
		};
		const pieces = [
			"%",
			"%2",
			"%26",
			"%3D",
			"%253D",
			"&",
			";",
			"=",
			"?",
			"#",
			"+",
			"/",
			"\\",
			"@",
			":",
			"//",
			"https:",
			"\ud800",
			"é",
			"q",
			"page",
			"\t",
			"%00",
			"%ff",
		];
		for (let round = 0; round < 20_000; round++) {
			const noise = (length: number) =>
				Array.from({ length }, () => pieces[random(pieces.length)]).join("");
			const address = `${["", HOST, "/"][random(3)]}${noise(random(4))}?${noise(random(6))}&token=hunter2${noise(random(6)).replaceAll("&", "")}`;
			const redacted = redactAddress(address);
			expect(redacted, address).not.toContain("hunter2");
			expect(redactAddress(redacted), address).toBe(redacted);
		}
	});
});

describe("redactAddressesInText", () => {
	it.each([
		[
			"Invalid URL: /x?email=a@b.test&page=2 at once",
			"Invalid URL: /x?email=REDACTED&page=2 at once",
		],
		["Invalid URL: cb?token=abc", "Invalid URL: cb?token=REDACTED"],
		[
			`GET (${HOST}/x?a=1&key=abc "${HOST}/y?key=abc",1`,
			`GET (${HOST}/x?a=1&key=REDACTED "${HOST}/y?key=REDACTED",1`,
		],
		["to https://u:p@h.test/ failed", "to https://h.test/ failed"],
	])("%s", (text, expected) => {
		expect(redactAddressesInText(text)).toBe(expected);
	});

	it.each([
		"Is token=abc valid? No #123, see a@b.test",
		"TypeError: x is not a function\n    at Foo.#bar (m:4:37)\n    at async a/b.js:1:2",
		"Fetch failed: https://a.example.test/x?page=2",
	])("leaves %j as it is", (text) => {
		expect(redactAddressesInText(text)).toBe(text);
	});

	it("stays fast on a long text", () => {
		const started = performance.now();
		redactAddressesInText("a".repeat(200_000));
		redactAddressesInText("https:/?".repeat(25_000));
		redactAddressesInText("/a?b=1 ".repeat(25_000));
		expect(performance.now() - started).toBeLessThan(2000);
	});
});

describe("redactUncaughtErrorLog", () => {
	const text = "Invalid URL: /x?token=hunter2";
	const redacted = "Invalid URL: /x?token=REDACTED";

	it("covers exceptions and unhandled rejections", () => {
		expect(
			redactUncaughtErrorLog({
				message: ["TypeError", text, `TypeError: ${text}\n    at m:1:2`],
				metadata: {
					source: "worker",
					exception: { name: "TypeError", message: text, hasStack: true },
				},
			}),
		).toEqual({
			message: ["TypeError", redacted, `TypeError: ${redacted}\n    at m:1:2`],
			metadata: {
				source: "worker",
				exception: { name: "TypeError", message: redacted, hasStack: true },
			},
		});
		expect(
			redactUncaughtErrorLog({ message: ["Unhandled rejection:", text] }),
		).toEqual({ message: ["Unhandled rejection:", redacted] });
	});

	it("leaves what the app logs itself", () => {
		const log = { message: [text], metadata: { source: "worker" } };
		expect(redactUncaughtErrorLog(log)).toBe(log);
	});
});

describe("redactOrigin", () => {
	it.each([
		["https://app.example.test", "https://app.example.test"],
		["https://app.example.test/", "https://app.example.test/"],
		["null", "null"],
		[
			"https://user:pw@app.example.test/a%20b?q=1&code=abc#x",
			"https://app.example.test/a%20b",
		],
		["/verify-email?email=a%40b.test", "/verify-email"],
	])("keeps no query of %s", (origin, expected) => {
		expect(redactOrigin(origin)).toBe(expected);
		expect(redactOrigin(expected)).toBe(expected);
	});
});
