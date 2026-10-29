import { SendBounceCommand } from "@aws-sdk/client-ses";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { getDeliveryFailureSender } from "@/config.js";

import { EmailPurpose } from "@meetploy/db";

import { createLogProvider, createSmtpProvider } from "./local.js";
import { createSesProvider } from "./ses.js";

import type { SendBounceInput } from "./types.js";
import type * as SesSdk from "@aws-sdk/client-ses";
import type * as SesV2Sdk from "@aws-sdk/client-sesv2";
import type * as Logger from "@meetploy/logger";

const mocks = vi.hoisted(() => ({
	send: vi.fn(),
	sendV2: vi.fn(),
	sendV2NoRetry: vi.fn(),
	config: vi.fn(),
	configV2: vi.fn(),
	credentials: vi.fn(async () => ({
		accessKeyId: "test-access-key",
		secretAccessKey: "test-secret-key",
		sessionToken: "test-session-token",
	})),
	log: vi.fn(),
}));

vi.mock("@aws-sdk/client-ses", async (importOriginal) => ({
	...(await importOriginal<typeof SesSdk>()),
	SESClient: class {
		public constructor(config: unknown) {
			mocks.config(config);
		}
		public send = mocks.send;
	},
}));
vi.mock("@aws-sdk/client-sesv2", async (importOriginal) => ({
	...(await importOriginal<typeof SesV2Sdk>()),
	SESv2Client: class {
		public send = mocks.sendV2;
		public constructor(config: { maxAttempts?: number }) {
			mocks.configV2(config);
			if (config.maxAttempts === 1) {
				this.send = mocks.sendV2NoRetry;
			}
		}
	},
}));
vi.mock("@/aws-credentials.js", () => ({
	sesCredentials: () => mocks.credentials,
}));
vi.mock("@meetploy/logger", async (importOriginal) => ({
	...(await importOriginal<typeof Logger>()),
	logger: { info: mocks.log },
}));

const input: SendBounceInput = {
	originalMessageId: "ses-received-id-not-rfc-message-id",
	recipient: "missing@in.ploy.email",
	bounceSender: "mailer-daemon@ploy.email",
	reason: "mailbox_missing",
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("EMAIL_AWS_REGION", "eu-west-1");
	mocks.send.mockResolvedValue({ MessageId: "ses-bounce-id" });
	mocks.sendV2.mockResolvedValue({ MessageId: "ses-regular-id" });
	mocks.sendV2NoRetry.mockResolvedValue({ MessageId: "ses-notification-id" });
});

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("native SES delivery status notifications", () => {
	test.each([
		{
			reason: "mailbox_missing" as const,
			status: "5.1.1",
			diagnostic: "smtp; 550 5.1.1 The recipient mailbox does not exist.",
			explanation: "The recipient mailbox does not exist.",
		},
		{
			reason: "delivery_failed" as const,
			status: "5.3.0",
			diagnostic: "smtp; 554 5.3.0 The message could not be delivered.",
			explanation: "The message could not be delivered.",
		},
	])(
		"sends fixed $status DSNs to the original envelope sender",
		async (dsn) => {
			const provider = createSesProvider();
			if (!provider.sendBounce) {
				throw new Error("SES must support native bounces");
			}
			expect(
				await provider.sendBounce({ ...input, reason: dsn.reason }),
			).toEqual({
				messageId: "ses-bounce-id",
			});
			expect(mocks.send).toHaveBeenCalledTimes(1);
			const command = mocks.send.mock.calls[0]?.[0] as SendBounceCommand;
			expect(command).toBeInstanceOf(SendBounceCommand);
			// Exact input excludes arbitrary To, envelope, content, or header controls.
			expect(command.input).toEqual({
				OriginalMessageId: input.originalMessageId,
				BounceSender: input.bounceSender,
				Explanation: dsn.explanation,
				BouncedRecipientInfoList: [
					{
						Recipient: input.recipient,
						RecipientDsnFields: {
							Action: "failed",
							Status: dsn.status,
							DiagnosticCode: dsn.diagnostic,
						},
					},
				],
			});
			expect(mocks.sendV2).not.toHaveBeenCalled();
		},
	);

	test("shares region and credential provider with SESv2, without implicit retries", async () => {
		createSesProvider();
		expect(mocks.config).toHaveBeenCalledWith({
			region: "eu-west-1",
			credentials: mocks.credentials,
			maxAttempts: 1,
		});
		expect(mocks.configV2).toHaveBeenCalledWith({
			region: "eu-west-1",
			credentials: mocks.credentials,
		});
		expect(await mocks.credentials()).toEqual({
			accessKeyId: "test-access-key",
			secretAccessKey: "test-secret-key",
			sessionToken: "test-session-token",
		});
	});

	test("disables implicit retries for durable owner alerts but not ordinary mail", async () => {
		const provider = createSesProvider();
		const email = {
			from: "mailer-daemon@ploy.email",
			to: ["verified-admin@example.com"],
			cc: [],
			bcc: [],
			subject: "Delivery failure",
			html: "",
			text: "A message could not be delivered.",
			purpose: EmailPurpose.AUTH,
			tenant: null,
			tags: {},
		};
		expect(
			(await provider.send({ ...email, disableRetries: true })).messageId,
		).toBe("ses-notification-id");
		expect(mocks.sendV2NoRetry).toHaveBeenCalledTimes(1);
		expect(mocks.sendV2).not.toHaveBeenCalled();
		expect((await provider.send(email)).messageId).toBe("ses-regular-id");
		expect(mocks.sendV2).toHaveBeenCalledTimes(1);
		expect(mocks.configV2).toHaveBeenCalledWith({
			region: "eu-west-1",
			credentials: mocks.credentials,
			maxAttempts: 1,
		});
	});

	test("rejects missing original SES receiver IDs before calling AWS", async () => {
		const provider = createSesProvider();
		if (!provider.sendBounce) {
			throw new Error("SES must support native bounces");
		}
		await expect(
			provider.sendBounce({ ...input, originalMessageId: "" }),
		).rejects.toThrow("SES receiver message ID is required");
		expect(mocks.send).not.toHaveBeenCalled();
	});

	test("does not report success when SES omits the bounce message ID", async () => {
		mocks.send.mockResolvedValue({});
		const provider = createSesProvider();
		if (!provider.sendBounce) {
			throw new Error("SES must support native bounces");
		}
		await expect(provider.sendBounce(input)).rejects.toThrow(
			"SES accepted the bounce without a message ID",
		);
	});

	test("propagates AWS rejection without substituting a normal email", async () => {
		mocks.send.mockRejectedValue(new Error("MessageRejected"));
		const provider = createSesProvider();
		if (!provider.sendBounce) {
			throw new Error("SES must support native bounces");
		}
		await expect(provider.sendBounce(input)).rejects.toThrow("MessageRejected");
		expect(mocks.sendV2).not.toHaveBeenCalled();
	});
});

describe("local bounce capabilities and configuration", () => {
	test("SMTP does not pretend a regular email is a DSN", () => {
		expect(createSmtpProvider().sendBounce).toBeUndefined();
	});

	test("log provider simulates without logging original mail or addresses", async () => {
		const provider = createLogProvider();
		if (!provider.sendBounce) {
			throw new Error("Log provider must simulate native bounces");
		}
		const result = await provider.sendBounce(input);
		expect(result.messageId).toMatch(/^log-/);
		expect(mocks.log).toHaveBeenCalledWith(
			"Delivery status notification simulated (EMAIL_PROVIDER=log)",
			{ reason: "mailbox_missing" },
		);
		expect(JSON.stringify(mocks.log.mock.calls)).not.toContain(input.recipient);
		expect(JSON.stringify(mocks.log.mock.calls)).not.toContain(
			input.originalMessageId,
		);
	});

	test("defaults bounce sender to the platform domain and allows configuration", () => {
		vi.stubEnv("EMAIL_PLATFORM_DOMAIN", "Example.COM");
		vi.stubEnv("EMAIL_BOUNCE_SENDER", undefined);
		expect(getDeliveryFailureSender()).toBe("mailer-daemon@example.com");
		vi.stubEnv("EMAIL_BOUNCE_SENDER", "postmaster@verified.example");
		expect(getDeliveryFailureSender()).toBe("postmaster@verified.example");
	});
});
