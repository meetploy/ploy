import { createVerify } from "node:crypto";

import { eventsTopicArn } from "@/config.js";

import { logger } from "@meetploy/logger";

export interface SnsMessage {
	Type: string;
	MessageId: string;
	TopicArn: string;
	Message: string;
	Timestamp: string;
	SignatureVersion: string;
	Signature: string;
	SigningCertURL: string;
	Subject?: string;
	SubscribeURL?: string;
	Token?: string;
}

const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com$/;

const NOTIFICATION_FIELDS = [
	"Message",
	"MessageId",
	"Subject",
	"Timestamp",
	"TopicArn",
	"Type",
] as const;
const SUBSCRIPTION_FIELDS = [
	"Message",
	"MessageId",
	"SubscribeURL",
	"Timestamp",
	"Token",
	"TopicArn",
	"Type",
] as const;

const certificates = new Map<string, Promise<string>>();

function isSnsUrl(raw: string | undefined, suffix?: string): raw is string {
	if (!raw) {
		return false;
	}
	try {
		const url = new URL(raw);
		return (
			url.protocol === "https:" &&
			SNS_HOST.test(url.hostname) &&
			(!suffix || url.pathname.endsWith(suffix))
		);
	} catch {
		return false;
	}
}

function certificate(url: string): Promise<string> {
	let cert = certificates.get(url);
	if (!cert) {
		cert = fetch(url).then(async (response) => {
			if (!response.ok) {
				throw new Error(`SNS certificate fetch failed (${response.status})`);
			}
			return await response.text();
		});
		cert.catch(() => certificates.delete(url));
		certificates.set(url, cert);
	}
	return cert;
}

function stringToSign(message: SnsMessage): string {
	const fields =
		message.Type === "Notification" ? NOTIFICATION_FIELDS : SUBSCRIPTION_FIELDS;
	return fields
		.filter((field) => message[field] !== undefined)
		.map((field) => `${field}\n${message[field]}\n`)
		.join("");
}

export function parseSnsMessage(body: string): SnsMessage | null {
	try {
		const parsed = JSON.parse(body) as Partial<SnsMessage>;
		return typeof parsed.Type === "string" &&
			typeof parsed.Signature === "string" &&
			typeof parsed.SigningCertURL === "string" &&
			typeof parsed.TopicArn === "string"
			? (parsed as SnsMessage)
			: null;
	} catch {
		return null;
	}
}

/**
 * Verifies that a message really comes from Amazon SNS for `topicArn`
 * (Ploy's events topic by default): the signing certificate must be served by
 * SNS over HTTPS and the signature must cover the canonical fields.
 */
export async function verifySnsMessage(
	message: SnsMessage,
	topicArn: string | null = eventsTopicArn(),
): Promise<boolean> {
	if (!topicArn || message.TopicArn !== topicArn) {
		return false;
	}
	if (!isSnsUrl(message.SigningCertURL, ".pem")) {
		return false;
	}
	const algorithm =
		message.SignatureVersion === "2"
			? "RSA-SHA256"
			: message.SignatureVersion === "1"
				? "RSA-SHA1"
				: null;
	if (!algorithm) {
		return false;
	}

	try {
		const verifier = createVerify(algorithm);
		verifier.update(stringToSign(message), "utf8");
		return verifier.verify(
			await certificate(message.SigningCertURL),
			message.Signature,
			"base64",
		);
	} catch (error) {
		logger.warn("Could not verify SNS message", {
			err: error instanceof Error ? error : new Error(String(error)),
		});
		return false;
	}
}

/** Confirms the events subscription by visiting its SNS SubscribeURL. */
export async function confirmSnsSubscription(
	message: SnsMessage,
): Promise<void> {
	if (!isSnsUrl(message.SubscribeURL)) {
		throw new Error("SNS SubscribeURL is not an SNS endpoint");
	}
	const response = await fetch(message.SubscribeURL);
	if (!response.ok) {
		throw new Error(
			`SNS subscription confirmation failed (${response.status})`,
		);
	}
}
