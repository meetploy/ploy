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
