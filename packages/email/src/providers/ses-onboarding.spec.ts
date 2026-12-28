import {
	BadRequestException,
	CreateEmailIdentityCommand,
	CreateTenantResourceAssociationCommand,
	DeleteEmailIdentityCommand,
	DeleteTenantResourceAssociationCommand,
	GetEmailIdentityCommand,
	NotFoundException,
	SendEmailCommand,
} from "@aws-sdk/client-sesv2";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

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

describe("SES customer domain removal", () => {
	const domain = "store.example.com";
	const association = {
		TenantName: "org-one",
		ResourceArn: `arn:aws:ses:us-east-1:123456789012:identity/${domain}`,
	};
	const associations = new Set<string>();
	let identityExists = false;

	beforeEach(() => {
		vi.stubEnv("EMAIL_AWS_ROLE_ARN", "");
		vi.stubEnv("EMAIL_AWS_ACCOUNT_ID", "123456789012");
		vi.stubEnv("EMAIL_AWS_REGION", "us-east-1");
		associations.clear();
		identityExists = false;
		// Like SES: an identity with a tenant association cannot be deleted.
		send.mockImplementation(async (command: unknown) => {
			if (command instanceof CreateEmailIdentityCommand) {
				identityExists = true;
				return { DkimAttributes: { Tokens: ["one"] } };
			}
			if (command instanceof CreateTenantResourceAssociationCommand) {
				associations.add(JSON.stringify(command.input));
			}
			if (
				command instanceof DeleteTenantResourceAssociationCommand &&
				!associations.delete(JSON.stringify(command.input))
			) {
				throw new NotFoundException({ message: "missing", $metadata: {} });
			}
			if (command instanceof DeleteEmailIdentityCommand) {
				if (associations.size > 0) {
					throw new BadRequestException({
						message: "Cannot delete because it has tenant associations.",
						$metadata: {},
					});
				}
				if (!identityExists) {
					throw new NotFoundException({ message: "missing", $metadata: {} });
				}
				identityExists = false;
			}
			return {};
		});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	test("removes the tenant association before the identity", async () => {
		const provider = createSesProvider();
		await provider.createDomainIdentity(domain, {
			tenant: "org-one",
			mailFromDomain: `bounce.${domain}`,
		});
		expect([...associations]).toEqual([JSON.stringify(association)]);

		await provider.deleteDomainIdentity(domain, { tenant: "org-one" });

		expect(associations.size).toBe(0);
		expect(identityExists).toBe(false);
	});

	test("deletes an identity whose association is already gone", async () => {
		const provider = createSesProvider();
		identityExists = true;

		await provider.deleteDomainIdentity(domain, { tenant: "org-one" });
		expect(identityExists).toBe(false);

		// A retry after both are gone still succeeds.
		await provider.deleteDomainIdentity(domain, { tenant: "org-one" });
	});

	test("keeps the identity when removing the association fails", async () => {
		send.mockRejectedValue(new Error("throttled"));

		await expect(
			createSesProvider().deleteDomainIdentity(domain, { tenant: "org-one" }),
		).rejects.toThrow("throttled");
		expect(send).toHaveBeenCalledTimes(1);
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
