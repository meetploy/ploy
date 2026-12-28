import { generateKeyPairSync } from "node:crypto";
import { createRequire } from "node:module";

import { describe, expect, test } from "vitest";

import { validateEmailCompose } from "@meetploy/shared";

import { authenticateCompose, buildComposedMessage } from "./compose.js";
import { messageHeader, splitMessage } from "./mime.js";

const require = createRequire(import.meta.url);
const { dkimSign } = require("mailauth/lib/dkim/sign.js") as {
	dkimSign: (raw: Buffer, options: unknown) => Promise<{ signatures: string }>;
};

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const publicKey = keys.publicKey
	.export({ type: "spki", format: "der" })
	.toString("base64");
const config = {
	receive: "compose@service.test",
	from: "Service Support <support@service.test>",
	senders: ["owner@example.com"],
};
const resolver = async () => [["v=DKIM1; k=rsa; p=" + publicKey]];
const headerList =
	"from:to:subject:date:message-id:mime-version:content-type:content-transfer-encoding";
function original(overrides: Record<string, string> = {}, extra = "") {
	const h = {
		From: "Private Owner <owner@example.com>",
		To: config.receive,
		Subject: "[to:customer@customer.test] Hello",
		Date: new Date().toUTCString(),
		"Message-ID": "<compose-1@example.com>",
		"MIME-Version": "1.0",
		"Content-Type": "text/plain; charset=utf-8",
		"Content-Transfer-Encoding": "8bit",
		...overrides,
	};
	return Buffer.from(
		Object.entries(h)
			.map(([k, v]) => k + ": " + v)
			.join("\r\n") +
			extra +
			"\r\n\r\nHello customer.\r\nPrivate body signature stays.\r\n",
	);
}
async function signed(
	raw = original(),
	headers = headerList,
	signingDomain = "example.com",
	extra: Record<string, unknown> = {},
) {
	const { signatures } = await dkimSign(raw, {
		// Without signTime the signer reads the clock twice, so a second ticking over
		// between the two reads yields an invalid signature.
		signTime: new Date(),
		headerList: headers,
		signatureData: [
			{
				signingDomain,
				selector: "compose",
				privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }),
				...extra,
			},
		],
	});
	return Buffer.concat([Buffer.from(signatures), raw]);
}
describe("authenticated inbox compose", () => {
	test("verifies a real aligned signature and constructs a fresh private message", async () => {
		const raw = await signed(
			original(
				{},
				"\r\nSender: owner@example.com\r\nReply-To: owner@example.com\r\nX-Private-Owner: owner@example.com\r\nAuthentication-Results: attacker; dkim=pass",
			),
		);
		const input = await authenticateCompose(raw, config, Date.now(), resolver);
		expect(input.recipient).toBe("customer@customer.test");
		const outgoing = buildComposedMessage(raw, config, input);
		expect(messageHeader(outgoing, "from")).toBe(config.from);
		expect(messageHeader(outgoing, "to")).toBe(input.recipient);
		expect(messageHeader(outgoing, "reply-to")).toBe("support@service.test");
		expect(messageHeader(outgoing, "subject")).toBe("Hello");
		expect(splitMessage(outgoing).header).not.toContain("owner@example.com");
		expect(messageHeader(outgoing, "message-id")).toBeNull();
		expect(messageHeader(outgoing, "references")).toBeNull();
		expect(Buffer.from(splitMessage(outgoing).body)).toEqual(
			Buffer.from(splitMessage(raw).body),
		);
	});
	test("does not trust a forged From or Authentication-Results", async () => {
		await expect(
			authenticateCompose(
				original({}, "\r\nAuthentication-Results: mx; dkim=pass; dmarc=pass"),
				config,
				Date.now(),
				resolver,
			),
		).rejects.toThrow();
	});
	test("rejects valid but unaligned DKIM", async () => {
		await expect(
			authenticateCompose(
				await signed(original(), headerList, "evil.test"),
				config,
				Date.now(),
				resolver,
			),
		).rejects.toThrow(/Aligned DKIM/);
	});
	for (const header of [
		"from",
		"to",
		"subject",
		"date",
		"message-id",
		"mime-version",
		"content-type",
		"content-transfer-encoding",
	]) {
		test("requires signed " + header, async () => {
			await expect(
				authenticateCompose(
					await signed(
						original(),
						headerList
							.split(":")
							.filter((name) => name !== header)
							.join(":"),
					),
					config,
					Date.now(),
					resolver,
				),
			).rejects.toThrow();
		});
	}
	for (const [old, replacement] of [
		["customer@customer.test", "victim@customer.test"],
		["Hello customer.", "Malicious body."],
		["charset=utf-8", "charset=us-ascii"],
	]) {
		test("rejects tampering with " + old, async () => {
			const raw = Buffer.from(
				(await signed()).toString().replace(old, replacement),
			);
			await expect(
				authenticateCompose(raw, config, Date.now(), resolver),
			).rejects.toThrow();
		});
	}
	test("fails closed when DNS fails", async () => {
		await expect(
			authenticateCompose(await signed(), config, Date.now(), async () => {
				throw new Error("DNS down");
			}),
		).rejects.toThrow();
	});
	test("rejects unsigned appended body via DKIM l=", async () => {
		const raw = await signed(original(), headerList, "example.com", {
			maxBodyLength: 10,
		});
		await expect(
			authenticateCompose(raw, config, Date.now(), resolver),
		).rejects.toThrow();
	});
	for (const subject of [
		"[to:one@customer.test,two@customer.test] Hello",
		"[to:Owner <one@customer.test>] Hello",
		"[to:support@service.test] Hello",
		"[to:owner@example.com] Hello",
		"[to:support+ploy-12345678901234567890@service.test] Hello",
		"[to:postmaster@customer.test] Hello",
		"[to:customer@customer.test] ",
		"Re: [to:customer@customer.test] Hello",
	]) {
		test("rejects unsafe subject " + subject, async () => {
			await expect(
				authenticateCompose(
					await signed(original({ Subject: subject })),
					config,
					Date.now(),
					resolver,
				),
			).rejects.toThrow();
		});
	}
	for (const extra of [
		"\r\nCc: another@customer.test",
		"\r\nFrom: owner@example.com",
		"\r\nAuto-Submitted: auto-replied",
		"\r\nList-ID: list.example.com",
		"\r\nIn-Reply-To: <old@example.com>",
	]) {
		test(
			"rejects copies, duplicate headers and loops: " + extra.trim(),
			async () => {
				await expect(
					authenticateCompose(
						await signed(original({}, extra)),
						config,
						Date.now(),
						resolver,
					),
				).rejects.toThrow();
			},
		);
	}
	test("rejects stale and future mail", async () => {
		for (const delta of [-3_600_001, 301_000]) {
			await expect(
				authenticateCompose(
					await signed(
						original({ Date: new Date(Date.now() + delta).toUTCString() }),
					),
					config,
					Date.now(),
					resolver,
				),
			).rejects.toThrow();
		}
	});
	test("a different mailbox at the same authenticated domain cannot compose", async () => {
		await expect(
			authenticateCompose(
				await signed(original({ From: "other@example.com" })),
				config,
				Date.now(),
				resolver,
			),
		).rejects.toThrow();
	});
	test("configuration requires separate explicit exact mailbox opt-in", () => {
		expect(() =>
			validateEmailCompose(config, { receive: ["support@service.test"] }),
		).not.toThrow();
		for (const override of [
			{ senders: ["*@example.com"] },
			{ senders: [] },
			{ receive: "support@service.test" },
			{ receive: "compose+tag@service.test" },
		]) {
			expect(() =>
				validateEmailCompose(
					{ ...config, ...override },
					{ receive: ["support@service.test"] },
				),
			).toThrow();
		}
		expect(() =>
			validateEmailCompose(config, { receive: [], allowed_from: [] }),
		).toThrow();
		expect(() =>
			validateEmailCompose(config, {
				receive: ["support@service.test"],
				allowed_from: ["other@service.test"],
			}),
		).not.toThrow();
	});
});

const fixedConfig = {
	...config,
	format: "plain-utf8-quoted-printable" as const,
};
const plainPrelude = "Ploy-Compose: plain-utf8-quoted-printable\r\n\r\n";
function fixedOriginal(
	overrides: Record<string, string | undefined> = {},
	content = "Hello =C3=A9.\r\n",
) {
	const fields: Record<string, string> = {
		"Content-Transfer-Encoding": "quoted-printable",
	};
	for (const [name, value] of Object.entries(overrides)) {
		if (value !== undefined) {
			fields[name] = value;
		}
	}
	return Buffer.from(
		original(fields)
			.toString()
			.replace("Hello customer.\r\nPrivate body signature stays.\r\n", content),
	);
}
const identityHeaders = "from:to:subject:date:message-id";

test("fixed plain profile binds interpretation to trusted config, not unsigned MIME", async () => {
	const raw = await signed(fixedOriginal(), identityHeaders);
	const input = await authenticateCompose(
		raw,
		fixedConfig,
		Date.now(),
		resolver,
	);
	const output = buildComposedMessage(raw, fixedConfig, input);
	expect(messageHeader(output, "content-type")).toBe(
		"text/plain; charset=utf-8",
	);
	expect(messageHeader(output, "content-transfer-encoding")).toBe(
		"quoted-printable",
	);
	expect(Buffer.from(splitMessage(output).body).toString()).toBe(
		"\r\n\r\nHello =C3=A9.\r\n",
	);
	expect(Buffer.from(output).toString()).not.toContain("Ploy-Compose:");
	expect(splitMessage(output).header).not.toContain("owner@example.com");
});
for (const overrides of [
	{ "Content-Type": "text/html; charset=utf-8" },
	{ "Content-Type": "text/plain; charset=iso-8859-1" },
	{ "Content-Type": "multipart/mixed; boundary=attachment" },
	{ "Content-Transfer-Encoding": "base64" },
	{ "MIME-Version": "2.0" },
]) {
	test(
		"fixed plain rejects contradictory unsigned MIME " +
			JSON.stringify(overrides),
		async () => {
			await expect(
				authenticateCompose(
					await signed(fixedOriginal(overrides), identityHeaders),
					fixedConfig,
					Date.now(),
					resolver,
				),
			).rejects.toThrow();
		},
	);
}
for (const content of [
	"",
	"invalid=QQ\r\n",
	"invalid=C3=28\r\n",
	"x".repeat(77) + "\r\n",
	plainPrelude + "invalid=QQ\r\n",
	plainPrelude + "invalid=C3=28\r\n",
	plainPrelude + "x".repeat(77) + "\r\n",
]) {
	test(
		"fixed plain refuses empty and invalid payloads with or without legacy prelude: " +
			content.slice(0, 30),
		async () => {
			await expect(
				authenticateCompose(
					await signed(fixedOriginal({}, content), identityHeaders),
					fixedConfig,
					Date.now(),
					resolver,
				),
			).rejects.toThrow();
		},
	);
}
test("fixed plain still requires every signed identity and instruction header", async () => {
	for (const header of identityHeaders.split(":")) {
		await expect(
			authenticateCompose(
				await signed(
					fixedOriginal(),
					identityHeaders
						.split(":")
						.filter((name) => name !== header)
						.join(":"),
				),
				fixedConfig,
				Date.now(),
				resolver,
			),
		).rejects.toThrow();
	}
});
test("fixed plain rejects body tampering even though MIME metadata is unsigned", async () => {
	const raw = Buffer.from(
		(await signed(fixedOriginal(), identityHeaders))
			.toString()
			.replace("Hello =C3=A9", "Changed =C3=A9"),
	);
	await expect(
		authenticateCompose(raw, fixedConfig, Date.now(), resolver),
	).rejects.toThrow();
});

test("accepts a single signed compose mailbox with Proton automatic display-name formatting", async () => {
	const raw = await signed(
		fixedOriginal({ To: `"compose@service.test" <compose@service.test>` }),
		identityHeaders,
	);
	await expect(
		authenticateCompose(raw, fixedConfig, Date.now(), resolver),
	).resolves.toHaveProperty("recipient", "customer@customer.test");
});
for (const to of [
	"other@example.com, Compose <compose@service.test>",
	"compose@service.test, other@example.com",
	"Group: <compose@service.test>",
	`"Compose" <compose@service.test>, other@example.com`,
	"compose+tag@service.test",
]) {
	test("rejects compose recipient lists or groups: " + to, async () => {
		await expect(
			authenticateCompose(
				await signed(fixedOriginal({ To: to }), identityHeaders),
				fixedConfig,
				Date.now(),
				resolver,
			),
		).rejects.toThrow();
	});
}

test("fixed plain accepts real DKIM markerless Unicode under trusted project format", async () => {
	const raw = await signed(
		fixedOriginal(
			{},
			"Hello Caf=C3=A9.\r\nNormal body, no special first line.\r\n",
		),
		identityHeaders,
	);
	const input = await authenticateCompose(
		raw,
		fixedConfig,
		Date.now(),
		resolver,
	);
	const output = buildComposedMessage(raw, fixedConfig, input);
	expect(Buffer.from(splitMessage(output).body).toString()).toBe(
		"\r\n\r\nHello Caf=C3=A9.\r\nNormal body, no special first line.\r\n",
	);
	expect(messageHeader(output, "content-type")).toBe(
		"text/plain; charset=utf-8",
	);
	expect(messageHeader(output, "content-transfer-encoding")).toBe(
		"quoted-printable",
	);
});

test("fixed plain preserves old signed prelude compatibility", async () => {
	const raw = await signed(
		fixedOriginal({}, plainPrelude + "Hello =C3=A9.\r\n"),
		identityHeaders,
	);
	const input = await authenticateCompose(
		raw,
		fixedConfig,
		Date.now(),
		resolver,
	);
	expect(
		Buffer.from(
			splitMessage(buildComposedMessage(raw, fixedConfig, input)).body,
		).toString(),
	).toBe("\r\n\r\nHello =C3=A9.\r\n");
});

const appleHeaders =
	"from:content-type:mime-version:subject:message-id:date:to";
const appleMime = {
	"MIME-Version": "1.0 (Mac OS X Mail 16.0 \\(3864.600.51.1.1\\))",
	"Content-Type": "text/plain;\r\n\tcharset=us-ascii",
	"Content-Transfer-Encoding": "7bit",
};
const appleLine =
	"Sorry for the late reply on your inquiry. We generally accept resellers, as long as you abide by our terms.";

test("fixed plain accepts Apple Mail ASCII 7bit plain text with a commented MIME-Version", async () => {
	const raw = await signed(
		fixedOriginal(appleMime, appleLine + "\r\n\r\nCheers\r\n"),
		appleHeaders,
	);
	const input = await authenticateCompose(
		raw,
		fixedConfig,
		Date.now(),
		resolver,
	);
	const output = buildComposedMessage(raw, fixedConfig, input);
	expect(messageHeader(output, "mime-version")).toBe("1.0");
	expect(messageHeader(output, "content-type")).toBe(
		"text/plain; charset=utf-8",
	);
	expect(messageHeader(output, "content-transfer-encoding")).toBe("7bit");
	expect(Buffer.from(splitMessage(output).body).toString()).toBe(
		"\r\n\r\n" + appleLine + "\r\n\r\nCheers\r\n",
	);
});

test("fixed plain accepts Apple Mail UTF-8 quoted-printable with a commented MIME-Version", async () => {
	const raw = await signed(
		fixedOriginal({
			"MIME-Version": appleMime["MIME-Version"],
			"Content-Type": "text/plain; charset=utf-8",
		}),
		appleHeaders,
	);
	const input = await authenticateCompose(
		raw,
		fixedConfig,
		Date.now(),
		resolver,
	);
	expect(
		Buffer.from(
			splitMessage(buildComposedMessage(raw, fixedConfig, input)).body,
		).toString(),
	).toBe("\r\n\r\nHello =C3=A9.\r\n");
});

for (const [name, content] of [
	["an equals sign", "Price =3D 5\r\n"],
	["non-ASCII bytes", "Caf\u00e9\r\n"],
	["a bare LF", "Hello\ncustomer\r\n"],
	["a line over 998 characters", "x".repeat(999) + "\r\n"],
]) {
	test("fixed plain refuses 7bit with " + name, async () => {
		await expect(
			authenticateCompose(
				await signed(fixedOriginal(appleMime, content), appleHeaders),
				fixedConfig,
				Date.now(),
				resolver,
			),
		).rejects.toThrow();
	});
}

test("fixed plain treats a missing transfer encoding as 7bit", async () => {
	const raw = await signed(
		Buffer.from(
			fixedOriginal(appleMime, "Hello.\r\n")
				.toString()
				.replace("Content-Transfer-Encoding: 7bit\r\n", ""),
		),
		appleHeaders,
	);
	const input = await authenticateCompose(
		raw,
		fixedConfig,
		Date.now(),
		resolver,
	);
	expect(
		messageHeader(
			buildComposedMessage(raw, fixedConfig, input),
			"content-transfer-encoding",
		),
	).toBe("7bit");
});

test("unsigned transfer encoding cannot reinterpret an accepted 7bit body", async () => {
	const raw = await signed(
		fixedOriginal(appleMime, appleLine + "\r\n"),
		appleHeaders,
	);
	const asQuotedPrintable = Buffer.from(
		raw
			.toString("latin1")
			.replace(
				"Content-Transfer-Encoding: 7bit",
				"Content-Transfer-Encoding: quoted-printable",
			),
		"latin1",
	);
	// The long line is not valid quoted-printable, so the flip is refused
	// rather than decoded differently.
	await expect(
		authenticateCompose(asQuotedPrintable, fixedConfig, Date.now(), resolver),
	).rejects.toThrow();
	const asBase64 = Buffer.from(
		raw
			.toString("latin1")
			.replace(
				"Content-Transfer-Encoding: 7bit",
				"Content-Transfer-Encoding: base64",
			),
		"latin1",
	);
	await expect(
		authenticateCompose(asBase64, fixedConfig, Date.now(), resolver),
	).rejects.toThrow();
});

test("unsigned MIME cannot reinterpret authenticated markerless bytes as HTML or attachments", async () => {
	const content =
		"<b>Literal text</b> =C3=A9\r\n--boundary\r\nContent-Type: text/html\r\n\r\n";
	const raw = await signed(fixedOriginal({}, content), identityHeaders);
	const input = await authenticateCompose(
		raw,
		fixedConfig,
		Date.now(),
		resolver,
	);
	const output = buildComposedMessage(raw, fixedConfig, input);
	expect(messageHeader(output, "content-type")).toBe(
		"text/plain; charset=utf-8",
	);
	expect(Buffer.from(splitMessage(output).body).toString()).toBe(
		"\r\n\r\n" + content,
	);
	for (const [before, after] of [
		["text/plain; charset=utf-8", "text/html; charset=utf-8"],
		["text/plain; charset=utf-8", "multipart/mixed; boundary=boundary"],
		["quoted-printable", "base64"],
		["charset=utf-8", "charset=iso-8859-1"],
	]) {
		const changed = Buffer.from(raw.toString().replace(before, after));
		await expect(
			authenticateCompose(changed, fixedConfig, Date.now(), resolver),
		).rejects.toThrow();
	}
});

test("changing unsigned HTML metadata to the fixed profile only produces literal plain text", async () => {
	const content = "<html><b>Literal, never rendered HTML</b></html>\r\n";
	const signedHtml = await signed(
		fixedOriginal({ "Content-Type": "text/html; charset=utf-8" }, content),
		identityHeaders,
	);
	await expect(
		authenticateCompose(signedHtml, fixedConfig, Date.now(), resolver),
	).rejects.toThrow();
	const raw = Buffer.from(
		signedHtml.toString().replace("text/html", "text/plain"),
	);
	const input = await authenticateCompose(
		raw,
		fixedConfig,
		Date.now(),
		resolver,
	);
	const output = buildComposedMessage(raw, fixedConfig, input);
	expect(messageHeader(output, "content-type")).toBe(
		"text/plain; charset=utf-8",
	);
	expect(Buffer.from(splitMessage(output).body).toString()).toBe(
		"\r\n\r\n" + content,
	);
});

test("markerless compose never accepts partial DKIM body signatures or unsigned appended content", async () => {
	const raw = await signed(fixedOriginal(), identityHeaders, "example.com", {
		maxBodyLength: 5,
	});
	for (const candidate of [
		raw,
		Buffer.concat([raw, Buffer.from("Appended attacker text.\r\n")]),
	]) {
		await expect(
			authenticateCompose(candidate, fixedConfig, Date.now(), resolver),
		).rejects.toThrow(/Aligned DKIM/);
	}
});

test("markerless signed compose intent cannot be transplanted or changed", async () => {
	for (const [before, after] of [
		["compose@service.test", "support@service.test"],
		["customer@customer.test", "victim@customer.test"],
		["[to:customer@customer.test] Hello", "Ordinary subject"],
		["<compose-1@example.com>", "<attacker@example.com>"],
	]) {
		const raw = Buffer.from(
			(await signed(fixedOriginal(), identityHeaders))
				.toString()
				.replace(before, after),
		);
		await expect(
			authenticateCompose(raw, fixedConfig, Date.now(), resolver),
		).rejects.toThrow();
	}
});

test("markerless compose retains exact owner allowlist, freshness, spoof and DNS refusal", async () => {
	await expect(
		authenticateCompose(
			fixedOriginal({}, "Normal plain text.\r\n"),
			fixedConfig,
			Date.now(),
			resolver,
		),
	).rejects.toThrow();
	for (const overrides of [
		{ From: "other@example.com" },
		{ Date: new Date(Date.now() - 7_200_000).toUTCString() },
		{ Subject: "[to:owner@example.com] Loop" },
	]) {
		await expect(
			authenticateCompose(
				await signed(fixedOriginal(overrides), identityHeaders),
				fixedConfig,
				Date.now(),
				resolver,
			),
		).rejects.toThrow();
	}
	await expect(
		authenticateCompose(
			await signed(fixedOriginal(), identityHeaders),
			fixedConfig,
			Date.now(),
			async () => {
				throw new Error("DNS unavailable");
			},
		),
	).rejects.toThrow();
});

test("markerless compose rejects duplicated identity and instruction headers", async () => {
	for (const header of [
		"From: owner@example.com",
		"To: compose@service.test",
		"Subject: [to:customer@customer.test] Hello",
		"Date: " + new Date().toUTCString(),
		"Message-ID: <compose-1@example.com>",
	]) {
		const raw = Buffer.from(
			fixedOriginal()
				.toString()
				.replace("\r\n\r\n", "\r\n" + header + "\r\n\r\n"),
		);
		await expect(
			authenticateCompose(
				await signed(raw, identityHeaders),
				fixedConfig,
				Date.now(),
				resolver,
			),
		).rejects.toThrow(/Duplicate/);
	}
});

test("markerless compose cannot combine incomplete signatures for authorization", async () => {
	const first = await signed(fixedOriginal(), "from:to:subject");
	const raw = await signed(first, "from:date:message-id");
	await expect(
		authenticateCompose(raw, fixedConfig, Date.now(), resolver),
	).rejects.toThrow(/Aligned DKIM/);
});

test("DKIM-equivalent header whitespace leaves authenticated recipient and dedupe identity unchanged", async () => {
	const raw = await signed(fixedOriginal(), identityHeaders);
	const originalInput = await authenticateCompose(
		raw,
		fixedConfig,
		Date.now(),
		resolver,
	);
	const variant = Buffer.from(
		raw
			.toString()
			.replace("To: compose", "To:\t compose")
			.replace("Message-ID: <", "Message-ID:\t <"),
	);
	const input = await authenticateCompose(
		variant,
		fixedConfig,
		Date.now(),
		resolver,
	);
	expect([
		input.sender,
		input.messageId,
		input.recipient,
		input.subject,
	]).toEqual([
		originalInput.sender,
		originalInput.messageId,
		originalInput.recipient,
		originalInput.subject,
	]);
});

describe("real mail client shapes", () => {
	const sentAt = "Wed, 2 Dec 2026 20:57:05 +0800";
	const now = Date.parse(sentAt) + 60_000;
	const gmailHeaders =
		"content-type:to:subject:message-id:date:from:mime-version:from:to:cc:subject:date:message-id:reply-to:content-type";
	const appleHeaders =
		"to:date:message-id:subject:mime-version:content-type:from";
	const gmailBody = [
		"Hi team,",
		"",
		"The listing at https://directory.test/tool/service?ref=listing&utm=1 links",
		'with rel="noopener noreferrer nofollow sponsored", not the advertised',
		"dofollow backlink.",
		"",
		"Best regards,",
		"Owner",
		"",
	].join("\r\n");
	/** Gmail web, Plain text mode: no transfer encoding, folded subject, MIME headers signed. */
	function gmailPlain(
		body = gmailBody,
		subject = "[to:customer@customer.test] Paid listing is nofollow, not the\r\n advertised dofollow backlink",
	) {
		return Buffer.from(
			[
				"MIME-Version: 1.0",
				"From: Private Owner <owner@example.com>",
				"Date: " + sentAt,
				"Message-ID: <CAAH1WHyZeCdgo+LFYkZqs2vrNa6@mail.gmail.com>",
				"Subject: " + subject,
				"To: " + config.receive,
				'Content-Type: text/plain; charset="UTF-8"',
				"",
				body,
			].join("\r\n"),
		);
	}
	/** Apple Mail rich text: multipart/alternative, its own Return-Path, quoted-printable parts. */
	function appleRich(plainPart: string, extraPart = "") {
		const boundary = "Apple-Mail=_F8E68F89-74CA-4C0D-BFF9-A471DD6C68AA";
		return Buffer.from(
			[
				"Return-Path: <owner@example.com>",
				"Received: from smtpclient.apple ([192.0.2.1])",
				"\tby smtp.example.com with ESMTPSA id abc",
				"From: Private Owner <owner@example.com>",
				"Content-Type: multipart/alternative;",
				'\tboundary="' + boundary + '"',
				"Mime-Version: 1.0 (Mac OS X Mail 16.0 \\(3864.600.51.1.1\\))",
				"Subject: [to:customer@customer.test] Paid listing is nofollow, not the",
				" advertised dofollow backlink",
				"Message-Id: <AEBCA4C0-FFE4-4A9E-8E33-DAC462B8E20D@example.com>",
				"Date: " + sentAt,
				"To: " + config.receive,
				"X-Mailer: Apple Mail (2.3864.600.51.1.1)",
				"",
				"",
				"--" + boundary,
				plainPart,
				...(extraPart ? ["--" + boundary, extraPart] : []),
				"--" + boundary,
				"Content-Transfer-Encoding: quoted-printable",
				"Content-Type: text/html;",
				"\tcharset=utf-8",
				"",
				// Apple Mail ends a part with a soft line break before the delimiter.
				'<html><body><a href=3D"https://evil.test">Hidden HTML link</a></body></h=',
				"tml>=",
				"--" + boundary + "--",
				"",
			].join("\r\n"),
		);
	}
	const applePlain = [
		"Content-Transfer-Encoding: quoted-printable",
		"Content-Type: text/plain;",
		"\tcharset=utf-8",
		"",
		"Hi team,",
		"=20",
		'The listing links with rel=3D"noopener nofollow" instead of a dofollow =',
		"backlink. Caf=C3=A9 regards.",
	].join("\r\n");
	const bodyOf = (message: Uint8Array) =>
		Buffer.from(splitMessage(message).body).toString().slice(4);

	test("accepts Gmail plain text with a folded subject and = in links", async () => {
		const raw = await signed(gmailPlain(), gmailHeaders);
		const input = await authenticateCompose(raw, fixedConfig, now, resolver);
		expect(input.recipient).toBe("customer@customer.test");
		expect(input.subject).toBe(
			"Paid listing is nofollow, not the advertised dofollow backlink",
		);
		const output = buildComposedMessage(raw, fixedConfig, input);
		expect(messageHeader(output, "content-transfer-encoding")).toBe("7bit");
		expect(bodyOf(output)).toBe(gmailBody);
	});

	test("refuses Gmail plain text whose = sequences also read as quoted-printable", async () => {
		await expect(
			authenticateCompose(
				await signed(
					gmailPlain("Use code A=3D5 at checkout.\r\n"),
					gmailHeaders,
				),
				fixedConfig,
				now,
				resolver,
			),
		).rejects.toThrow(/also read as quoted-printable/);
	});

	test("an unsigned transfer encoding added to Gmail plain text cannot change its text", async () => {
		const raw = await signed(gmailPlain(), gmailHeaders);
		for (const encoding of ["quoted-printable", "base64"]) {
			const changed = Buffer.from(
				raw
					.toString("latin1")
					.replace(
						'charset="UTF-8"\r\n',
						'charset="UTF-8"\r\nContent-Transfer-Encoding: ' +
							encoding +
							"\r\n",
					),
				"latin1",
			);
			await expect(
				authenticateCompose(changed, fixedConfig, now, resolver),
			).rejects.toThrow();
		}
	});

	test("accepts Gmail plain text with an encoded-word subject", async () => {
		const raw = await signed(
			gmailPlain(
				gmailBody,
				"=?UTF-8?Q?=5Bto=3Acustomer=40customer=2Etest=5D_Caf=C3=A9_question?=",
			),
			gmailHeaders,
		);
		const input = await authenticateCompose(raw, fixedConfig, now, resolver);
		expect(input.recipient).toBe("customer@customer.test");
		expect(input.subject).toBe("Café question");
		expect(
			messageHeader(buildComposedMessage(raw, fixedConfig, input), "subject"),
		).toMatch(/^=\?UTF-8\?B\?/);
	});

	test("uses the plain part of Apple Mail rich text and drops its HTML", async () => {
		const raw = await signed(appleRich(applePlain), appleHeaders);
		const input = await authenticateCompose(raw, fixedConfig, now, resolver);
		const output = buildComposedMessage(raw, fixedConfig, input);
		expect(messageHeader(output, "content-type")).toBe(
			"text/plain; charset=utf-8",
		);
		expect(messageHeader(output, "content-transfer-encoding")).toBe(
			"quoted-printable",
		);
		const text = Buffer.from(
			bodyOf(output)
				.replace(/=\r\n/g, "")
				.replace(/=([0-9A-F]{2})/g, "%$1"),
		).toString();
		expect(decodeURIComponent(text)).toBe(
			'Hi team,\r\n \r\nThe listing links with rel="noopener nofollow" instead of a dofollow backlink. Café regards.',
		);
		expect(Buffer.from(output).toString()).not.toContain("Hidden HTML link");
		expect(Buffer.from(output).toString()).not.toContain("Apple-Mail");
	});

	test("decodes a base64 plain part of a Gmail rich-text message", async () => {
		const boundary = "000000000000a1b2c3d4e5f6";
		const raw = await signed(
			Buffer.from(
				[
					"MIME-Version: 1.0",
					"From: Private Owner <owner@example.com>",
					"Date: " + sentAt,
					"Message-ID: <CAAH1WHy-rich@mail.gmail.com>",
					"Subject: [to:customer@customer.test] Hello",
					"To: " + config.receive,
					'Content-Type: multipart/alternative; boundary="' + boundary + '"',
					"",
					"--" + boundary,
					'Content-Type: text/plain; charset="UTF-8"',
					"Content-Transfer-Encoding: base64",
					"",
					Buffer.from("Grüße aus Berlin.\r\n").toString("base64"),
					"--" + boundary,
					'Content-Type: text/html; charset="UTF-8"',
					"Content-Transfer-Encoding: quoted-printable",
					"",
					'<div dir=3D"ltr">Gr=C3=BC=C3=9Fe aus Berlin.</div>',
					"",
					"--" + boundary + "--",
					"",
				].join("\r\n"),
			),
			gmailHeaders,
		);
		const input = await authenticateCompose(raw, fixedConfig, now, resolver);
		expect(input.plain?.text).toBe("Grüße aus Berlin.\r\n");
	});

	test("refuses rich text when DKIM does not sign Content-Type", async () => {
		await expect(
			authenticateCompose(
				await signed(appleRich(applePlain), identityHeaders),
				fixedConfig,
				now,
				resolver,
			),
		).rejects.toThrow(/DKIM signs their Content-Type/);
	});

	test("refuses attachments and inline images inside rich text", async () => {
		for (const extra of [
			"Content-Type: image/png; name=logo.png\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=",
			"Content-Type: text/plain; charset=utf-8\r\nContent-Disposition: attachment; filename=notes.txt\r\n\r\nNotes",
			'Content-Type: multipart/related; boundary=inner\r\n\r\n--inner\r\nContent-Type: text/html\r\n\r\n<img src=3D"cid:logo">\r\n--inner--',
		]) {
			await expect(
				authenticateCompose(
					await signed(appleRich(applePlain, extra), appleHeaders),
					fixedConfig,
					now,
					resolver,
				),
			).rejects.toThrow(/Attachments/);
		}
	});

	test("refuses tampering with the plain part of signed rich text", async () => {
		const raw = await signed(appleRich(applePlain), appleHeaders);
		await expect(
			authenticateCompose(
				Buffer.from(
					raw.toString("latin1").replace("Hi team", "Hi there"),
					"latin1",
				),
				fixedConfig,
				now,
				resolver,
			),
		).rejects.toThrow(/Aligned DKIM.*body hash did not verify/);
	});

	test("a signed Content-Transfer-Encoding selects the decoder", async () => {
		const raw = await signed(
			Buffer.from(
				gmailPlain(Buffer.from("Grüße, A=3D5.\r\n").toString("base64") + "\r\n")
					.toString()
					.replace(
						'charset="UTF-8"',
						'charset="UTF-8"\r\nContent-Transfer-Encoding: base64',
					),
			),
			gmailHeaders + ":content-transfer-encoding",
		);
		const input = await authenticateCompose(raw, fixedConfig, now, resolver);
		expect(input.plain?.text).toBe("Grüße, A=3D5.\r\n");
	});

	test("keeps format=flowed only from a signed Content-Type", async () => {
		const flowed = (raw: Buffer) =>
			Buffer.from(
				raw
					.toString()
					.replace('charset="UTF-8"', 'charset="UTF-8"; format=flowed'),
			);
		const signedFlowed = await signed(flowed(gmailPlain()), gmailHeaders);
		const input = await authenticateCompose(
			signedFlowed,
			fixedConfig,
			now,
			resolver,
		);
		expect(
			messageHeader(
				buildComposedMessage(signedFlowed, fixedConfig, input),
				"content-type",
			),
		).toBe("text/plain; charset=utf-8; format=flowed");
		const unsignedFlowed = flowed(await signed(gmailPlain(), identityHeaders));
		const unsignedInput = await authenticateCompose(
			unsignedFlowed,
			fixedConfig,
			now,
			resolver,
		);
		expect(unsignedInput.plain?.flowed).toBeNull();
	});

	test("names the failed check in refusals", async () => {
		const raw = gmailPlain();
		const cases: [() => Promise<unknown>, RegExp][] = [
			[
				async () =>
					await authenticateCompose(
						await signed(raw, gmailHeaders, "gappssmtp.test"),
						fixedConfig,
						now,
						resolver,
					),
				/signed by gappssmtp\.test, not example\.com/,
			],
			[
				async () =>
					await authenticateCompose(
						await signed(raw, "from:to:date:message-id"),
						fixedConfig,
						now,
						resolver,
					),
				/does not sign subject/,
			],
			[
				async () =>
					await authenticateCompose(
						await signed(raw, gmailHeaders),
						fixedConfig,
						now + 2 * 3_600_000,
						resolver,
					),
				/121 minutes old/,
			],
			[
				async () =>
					await authenticateCompose(
						await signed(raw, gmailHeaders),
						{ ...fixedConfig, senders: ["other@example.com"] },
						now,
						resolver,
					),
				/owner@example\.com is not an allowed compose sender/,
			],
			[
				async () =>
					await authenticateCompose(
						await signed(
							gmailPlain(gmailBody, "Paid listing is nofollow"),
							gmailHeaders,
						),
						fixedConfig,
						now,
						resolver,
					),
				/must start with \[to:/,
			],
		];
		for (const [run, message] of cases) {
			await expect(run()).rejects.toThrow(message);
		}
	});
});
