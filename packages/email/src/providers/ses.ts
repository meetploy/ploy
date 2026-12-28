import { SendBounceCommand, SESClient } from "@aws-sdk/client-ses";
import {
	CreateEmailIdentityCommand,
	CreateTenantCommand,
	CreateTenantResourceAssociationCommand,
	DeleteEmailIdentityCommand,
	DeleteSuppressedDestinationCommand,
	DeleteTenantResourceAssociationCommand,
	GetEmailIdentityCommand,
	GetSuppressedDestinationCommand,
	PutEmailIdentityMailFromAttributesCommand,
	SendEmailCommand,
	SESv2Client,
} from "@aws-sdk/client-sesv2";

import { sesCredentials } from "@/aws-credentials.js";
import {
	configurationSetName,
	configurationSetNames,
	sesAccountId,
	sesRegion,
} from "@/config.js";

import type {
	DomainCheckState,
	DomainIdentity,
	DomainIdentityStatus,
	EmailProvider,
	OutgoingEmail,
	OutgoingRawEmail,
	ProviderSendResult,
} from "@/providers/types.js";

function errorName(error: unknown): string | undefined {
	return error instanceof Error ? error.name : undefined;
}

async function ignoring<T>(
	names: string[],
	run: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await run();
	} catch (error) {
		const name = errorName(error);
		if (name && names.includes(name)) {
			return undefined;
		}
		throw error;
	}
}

/** SES message tag values allow letters, digits, `_` and `-`. */
function tagValue(value: string): string {
	return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256) || "_";
}

/**
 * The Message-ID header SES gives a message: `<id@email.amazonses.com>` in
 * us-east-1, `<id@<region>.amazonses.com>` elsewhere.
 */
export function sesHeaderMessageId(messageId: string, region: string): string {
	const host = region === "us-east-1" ? "email" : region;
	return `<${messageId}@${host}.amazonses.com>`;
}

function sent(messageId: string | undefined): ProviderSendResult {
	if (!messageId) {
		throw new Error("SES accepted the message without a message ID");
	}
	return {
		messageId,
		headerMessageId: sesHeaderMessageId(messageId, sesRegion()),
	};
}

function checkState(status: string | undefined): DomainCheckState {
	if (status === "SUCCESS") {
		return "success";
	}
	if (status === "FAILED") {
		return "failed";
	}
	return "pending";
}

/** Bounds a suppression list call, retries included; callers wait for it. */
const SUPPRESSION_TIMEOUT_MS = 8_000;

export function createSesProvider(): EmailProvider {
	const config = { region: sesRegion(), credentials: sesCredentials() };
	const client = new SESv2Client(config);
	const noRetryClient = new SESv2Client({ ...config, maxAttempts: 1 });
	// SendBounce has no idempotency key. Queue policy owns explicit retries;
	// SDK retries after an ambiguous response could emit duplicate DSNs.
	const bounceClient = new SESClient({ ...config, maxAttempts: 1 });

	function arn(resource: string): string | null {
		const account = sesAccountId();
		return account ? `arn:aws:ses:${sesRegion()}:${account}:${resource}` : null;
	}

	async function associate(tenant: string, resource: string): Promise<void> {
		const resourceArn = arn(resource);
		if (!resourceArn) {
			return;
		}
		await ignoring(["AlreadyExistsException"], () =>
			client.send(
				new CreateTenantResourceAssociationCommand({
					TenantName: tenant,
					ResourceArn: resourceArn,
				}),
			),
		);
	}

	async function disassociate(tenant: string, resource: string): Promise<void> {
		const resourceArn = arn(resource);
		if (!resourceArn) {
			return;
		}
		await ignoring(["NotFoundException"], () =>
			client.send(
				new DeleteTenantResourceAssociationCommand({
					TenantName: tenant,
					ResourceArn: resourceArn,
				}),
			),
		);
	}

	return {
		name: "ses",
		verifiesDomains: true,

		// SES routes this to the original envelope sender, never an arbitrary To.
		// Callers must enforce the receiver's 24h window and global 1 request/sec.
		// Sandbox recipient restrictions still apply; this is not a bypass.
		async sendBounce(input) {
			if (!input.originalMessageId.trim()) {
				throw new Error("SES receiver message ID is required");
			}
			const missing = input.reason === "mailbox_missing";
			const status = missing ? "5.1.1" : "5.3.0";
			const code = missing ? "550" : "554";
			const explanation = missing
				? "The recipient mailbox does not exist."
				: "The message could not be delivered.";
			const result = await bounceClient.send(
				new SendBounceCommand({
					OriginalMessageId: input.originalMessageId,
					BounceSender: input.bounceSender,
					Explanation: explanation,
					BouncedRecipientInfoList: [
						{
							Recipient: input.recipient,
							RecipientDsnFields: {
								Action: "failed",
								Status: status,
								DiagnosticCode: `smtp; ${code} ${status} ${explanation}`,
							},
						},
					],
				}),
			);
			if (!result.MessageId) {
				throw new Error("SES accepted the bounce without a message ID");
			}
			return { messageId: result.MessageId };
		},

		async send(email: OutgoingEmail) {
			const result = await (email.disableRetries ? noRetryClient : client).send(
				new SendEmailCommand({
					FromEmailAddress: email.from,
					Destination: {
						ToAddresses: email.to,
						CcAddresses: email.cc.length > 0 ? email.cc : undefined,
						BccAddresses: email.bcc.length > 0 ? email.bcc : undefined,
					},
					ReplyToAddresses: email.replyTo ? [email.replyTo] : undefined,
					Content: {
						Simple: {
							Subject: { Data: email.subject, Charset: "UTF-8" },
							Body: {
								...(email.html
									? { Html: { Data: email.html, Charset: "UTF-8" } }
									: {}),
								...(email.text
									? { Text: { Data: email.text, Charset: "UTF-8" } }
									: {}),
							},
							Headers: email.headers
								? Object.entries(email.headers).map(([Name, Value]) => ({
										Name,
										Value,
									}))
								: undefined,
						},
					},
					ConfigurationSetName: configurationSetName(email.purpose),
					TenantName: email.tenant ?? undefined,
					EmailTags: Object.entries(email.tags).map(([Name, Value]) => ({
						Name,
						Value: tagValue(Value),
					})),
				}),
			);
			return sent(result.MessageId);
		},

		async sendRaw(email: OutgoingRawEmail) {
			const result = await client.send(
				new SendEmailCommand({
					FromEmailAddress: email.from,
					Destination: { ToAddresses: email.to },
					Content: { Raw: { Data: email.raw } },
					ConfigurationSetName: configurationSetName(email.purpose),
					TenantName: email.tenant ?? undefined,
					EmailTags: Object.entries(email.tags).map(([Name, Value]) => ({
						Name,
						Value: tagValue(Value),
					})),
				}),
			);
			return sent(result.MessageId);
		},

		async ensureTenant(tenant) {
			await ignoring(["AlreadyExistsException"], () =>
				client.send(new CreateTenantCommand({ TenantName: tenant })),
			);
			for (const name of configurationSetNames()) {
				await associate(tenant, `configuration-set/${name}`);
			}
		},

		async createDomainIdentity(domain, { tenant, mailFromDomain }) {
			const created = await ignoring(["AlreadyExistsException"], () =>
				client.send(
					new CreateEmailIdentityCommand({
						EmailIdentity: domain,
						DkimSigningAttributes: { NextSigningKeyLength: "RSA_2048_BIT" },
					}),
				),
			);
			const tokens =
				created?.DkimAttributes?.Tokens ??
				(
					await client.send(
						new GetEmailIdentityCommand({ EmailIdentity: domain }),
					)
				).DkimAttributes?.Tokens ??
				[];

			await client.send(
				new PutEmailIdentityMailFromAttributesCommand({
					EmailIdentity: domain,
					MailFromDomain: mailFromDomain,
					BehaviorOnMxFailure: "USE_DEFAULT_VALUE",
				}),
			);
			if (tenant) {
				await associate(tenant, `identity/${domain}`);
			}

			const identity: DomainIdentity = { dkimTokens: tokens, mailFromDomain };
			return identity;
		},

		async getDomainIdentityStatus(domain) {
			const identity = await client.send(
				new GetEmailIdentityCommand({ EmailIdentity: domain }),
			);
			const dkim = checkState(identity.DkimAttributes?.Status);
			const mailFrom = identity.MailFromAttributes
				? checkState(identity.MailFromAttributes.MailFromDomainStatus)
				: null;
			const status: DomainIdentityStatus = {
				verified: identity.VerifiedForSendingStatus === true,
				dkim,
				mailFrom,
				error:
					dkim === "failed"
						? "The DKIM records were not found or do not match."
						: mailFrom === "failed"
							? "The MAIL FROM records were not found or do not match."
							: null,
			};
			return status;
		},

		async deleteDomainIdentity(domain, { tenant }) {
			// SES refuses to delete an identity a tenant is still associated with.
			if (tenant) {
				await disassociate(tenant, `identity/${domain}`);
			}
			await ignoring(["NotFoundException"], () =>
				client.send(new DeleteEmailIdentityCommand({ EmailIdentity: domain })),
			);
		},

		// Without a TenantName both calls use the account-level list, which is
		// the one Ploy's tenants send through.
		async getSuppression(email) {
			const result = await ignoring(["NotFoundException"], () =>
				client.send(
					new GetSuppressedDestinationCommand({ EmailAddress: email }),
					{ abortSignal: AbortSignal.timeout(SUPPRESSION_TIMEOUT_MS) },
				),
			);
			const entry = result?.SuppressedDestination;
			return entry
				? {
						reason: entry.Reason === "COMPLAINT" ? "complaint" : "bounce",
						messageId: entry.Attributes?.MessageId ?? null,
					}
				: null;
		},

		async removeSuppression(email) {
			await ignoring(["NotFoundException"], () =>
				client.send(
					new DeleteSuppressedDestinationCommand({ EmailAddress: email }),
					{ abortSignal: AbortSignal.timeout(SUPPRESSION_TIMEOUT_MS) },
				),
			);
		},
	};
}
