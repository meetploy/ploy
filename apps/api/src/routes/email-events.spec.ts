import { beforeEach, describe, expect, test, vi } from "vitest";

import { emailEvents } from "./email-events.js";

const { verifySnsMessage, confirmSnsSubscription, recordInboundEmail } =
	vi.hoisted(() => ({
		verifySnsMessage: vi.fn(),
		confirmSnsSubscription: vi.fn(),
		recordInboundEmail: vi.fn(),
	}));

vi.mock("@meetploy/email", async (importOriginal) => {
	const actual = await importOriginal<object>();
	return {
		...actual,
		verifySnsMessage,
		confirmSnsSubscription,
		recordInboundEmail,
	};
});

const INBOUND_TOPIC = "arn:aws:sns:us-east-1:1:ploy-email-inbound";

function sns(type: string, message: unknown) {
	return emailEvents.request("/inbound", {
		method: "POST",
		body: JSON.stringify({
			Type: type,
			MessageId: "m-1",
			TopicArn: INBOUND_TOPIC,
			Message: JSON.stringify(message),
			Timestamp: "2026-10-28T00:00:00.000Z",
			SignatureVersion: "2",
			Signature: "sig",
			SigningCertURL: "https://sns.us-east-1.amazonaws.com/cert.pem",
			SubscribeURL: "https://sns.us-east-1.amazonaws.com/?Action=Confirm",
		}),
	});
}

const received = {
	notificationType: "Received",
	mail: {
		source: "jane@example.com",
		messageId: "ses-1",
		commonHeaders: { subject: "Hi" },
	},
	receipt: {
		recipients: ["support@acme.ploy.email"],
		action: { type: "S3", bucketName: "bucket", objectKey: "inbound/ses-1" },
	},
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("EMAIL_INBOUND_SNS_TOPIC_ARN", INBOUND_TOPIC);
	verifySnsMessage.mockResolvedValue(true);
});

describe("POST /email/inbound", () => {
	test("refuses messages that do not verify for the inbound topic", async () => {
		verifySnsMessage.mockResolvedValue(false);
		const response = await sns("Notification", received);
		expect(response.status).toBe(403);
		expect(verifySnsMessage).toHaveBeenCalledWith(
			expect.objectContaining({ TopicArn: INBOUND_TOPIC }),
			INBOUND_TOPIC,
		);
		expect(recordInboundEmail).not.toHaveBeenCalled();
	});

	test("confirms the subscription", async () => {
		const response = await sns("SubscriptionConfirmation", "confirm");
		expect(response.status).toBe(204);
		expect(confirmSnsSubscription).toHaveBeenCalledTimes(1);
	});

	test("records received mail", async () => {
		const response = await sns("Notification", received);
		expect(response.status).toBe(204);
		expect(recordInboundEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				sesMessageId: "ses-1",
				source: "jane@example.com",
				recipients: ["support@acme.ploy.email"],
				objectKey: "inbound/ses-1",
			}),
		);
	});

	test("ignores notifications that are not stored mail", async () => {
		const response = await sns("Notification", { notificationType: "Bounce" });
		expect(response.status).toBe(204);
		expect(recordInboundEmail).not.toHaveBeenCalled();
	});
});
