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
