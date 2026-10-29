import { createSign, generateKeyPairSync } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { verifySnsMessage } from "./sns.js";

import type { SnsMessage } from "./sns.js";

const TOPIC = "arn:aws:sns:us-east-1:123456789012:ploy-email-events";
const CERT_URL =
	"https://sns.us-east-1.amazonaws.com/SimpleNotificationService-abc.pem";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
	modulusLength: 2048,
});
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();

function signed(overrides: Partial<SnsMessage> = {}): SnsMessage {
	const message: SnsMessage = {
		Type: "Notification",
		MessageId: "m-1",
		TopicArn: TOPIC,
		Message: JSON.stringify({ eventType: "Delivery" }),
		Timestamp: "2026-10-28T00:00:00.000Z",
		SignatureVersion: "2",
		Signature: "",
		SigningCertURL: CERT_URL,
		...overrides,
	};
	const canonical = ["Message", "MessageId", "Timestamp", "TopicArn", "Type"]
		.map((field) => `${field}\n${message[field as keyof SnsMessage]}\n`)
		.join("");
	message.Signature = createSign("RSA-SHA256")
		.update(canonical)
		.sign(privateKey, "base64");
	return message;
}

describe("verifySnsMessage", () => {
	beforeEach(() => {
		vi.stubEnv("EMAIL_SNS_TOPIC_ARN", TOPIC);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(publicPem, { status: 200 })),
		);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
	});

	test("accepts a correctly signed message for the events topic", async () => {
		expect(await verifySnsMessage(signed())).toBe(true);
	});

	test("rejects a tampered message", async () => {
		const message = signed();
		message.Message = JSON.stringify({ eventType: "Complaint" });
		expect(await verifySnsMessage(message)).toBe(false);
	});

	test("rejects another topic", async () => {
		expect(
			await verifySnsMessage(
				signed({ TopicArn: "arn:aws:sns:us-east-1:1:other" }),
			),
		).toBe(false);
	});

	test("checks the topic it is given instead of the events topic", async () => {
		const inbound = "arn:aws:sns:us-east-1:123456789012:ploy-email-inbound";
		expect(await verifySnsMessage(signed(), inbound)).toBe(false);
		expect(await verifySnsMessage(signed({ TopicArn: inbound }), inbound)).toBe(
			true,
		);
		expect(await verifySnsMessage(signed({ TopicArn: inbound }), null)).toBe(
			false,
		);
	});

	test("rejects certificates not served by SNS", async () => {
		expect(
			await verifySnsMessage(
				signed({ SigningCertURL: "https://evil.example.com/cert.pem" }),
			),
		).toBe(false);
		expect(fetch).not.toHaveBeenCalled();
	});
});
