import {
	CreateEmailIdentityCommand,
	GetEmailIdentityCommand,
	SendEmailCommand,
} from "@aws-sdk/client-sesv2";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { EmailPurpose } from "@meetploy/db";

import { createSesProvider } from "./ses.js";

import type * as SesSdk from "@aws-sdk/client-sesv2";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@aws-sdk/client-sesv2", async (importOriginal) => ({
	...(await importOriginal<typeof SesSdk>()),
	SESv2Client: class {
		public send = send;
	},
}));
vi.mock("@/aws-credentials.js", () => ({ sesCredentials: () => undefined }));

beforeEach(() => {
	send.mockReset();
	send.mockImplementation(async (command: unknown) => {
		if (command instanceof CreateEmailIdentityCommand) {
			return { DkimAttributes: { Tokens: ["one", "two", "three"] } };
		}
		if (command instanceof GetEmailIdentityCommand) {
			return {
				VerifiedForSendingStatus: true,
				DkimAttributes: { Status: "SUCCESS" },
			};
		}
		return {};
	});
});

describe("SES customer domain onboarding", () => {
	test("registers and verifies unrelated domains through SES at runtime", async () => {
		const provider = createSesProvider();
		for (const domain of ["store.example.com", "support.example.org"]) {
			expect(
				await provider.createDomainIdentity(domain, {
					tenant: null,
					mailFromDomain: `bounce.${domain}`,
				}),
			).toEqual({
				dkimTokens: ["one", "two", "three"],
				mailFromDomain: `bounce.${domain}`,
			});
			expect(await provider.getDomainIdentityStatus(domain)).toMatchObject({
				verified: true,
			});
			expect(send).toHaveBeenCalledWith(
				expect.objectContaining({
					input: expect.objectContaining({ EmailIdentity: domain }),
				}),
			);
		}
	});

	test("sends a threaded conversation from the fixed receiving address using SES", async () => {
		send.mockResolvedValue({ MessageId: "ses-reply" });
		const provider = createSesProvider();
		await provider.send({
			from: "Support <support+case-42@example.com>",
			to: ["customer@example.net"],
			cc: [],
			bcc: [],
			subject: "Re: Support conversation",
			html: "",
			text: "Thanks for your reply.",
			headers: {
				"In-Reply-To": "<customer@example.net>",
				References: "<customer@example.net>",
			},
			purpose: EmailPurpose.WORKER,
			tenant: null,
			tags: {},
		});
		const command = send.mock.calls[0][0] as SendEmailCommand;
		expect(command).toBeInstanceOf(SendEmailCommand);
		expect(command.input).toMatchObject({
			FromEmailAddress: "Support <support+case-42@example.com>",
			Destination: { ToAddresses: ["customer@example.net"] },
			Content: {
				Simple: {
					Headers: [
						{ Name: "In-Reply-To", Value: "<customer@example.net>" },
						{ Name: "References", Value: "<customer@example.net>" },
					],
				},
			},
		});
	});
});
