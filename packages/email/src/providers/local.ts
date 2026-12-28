import { randomUUID } from "node:crypto";

import nodemailer from "nodemailer";

import { logger } from "@meetploy/logger";

import type {
	EmailProvider,
	OutgoingEmail,
	OutgoingRawEmail,
	ProviderSendResult,
} from "@/providers/types.js";

/** Providers without a suppression list of their own. */
const noSuppressionList: Pick<
	EmailProvider,
	"getSuppression" | "removeSuppression"
> = {
	getSuppression: async () => null,
	removeSuppression: async () => {},
};

/**
 * Providers without domain verification: any domain is accepted as soon as it
 * is added, and no DNS records are required.
 */
function unverifiedDomains(): Pick<
	EmailProvider,
	| "verifiesDomains"
	| "ensureTenant"
	| "createDomainIdentity"
	| "getDomainIdentityStatus"
	| "deleteDomainIdentity"
> {
	return {
		verifiesDomains: false,
		ensureTenant: async () => {},
		createDomainIdentity: async () => ({
			dkimTokens: [],
			mailFromDomain: null,
		}),
		getDomainIdentityStatus: async () => ({
			verified: true,
			dkim: "success",
			mailFrom: null,
			error: null,
		}),
		deleteDomainIdentity: async () => {},
	};
}

function logged(): ProviderSendResult {
	const messageId = `log-${randomUUID()}`;
	return { messageId, headerMessageId: `<${messageId}@localhost>` };
}

/** SMTP returns the Message-ID header it set; it doubles as the ID. */
function smtpSent(info: { messageId: string }): ProviderSendResult {
	return { messageId: info.messageId, headerMessageId: info.messageId };
}

/** Logs messages instead of sending them (local development and tests). */
export function createLogProvider(): EmailProvider {
	return {
		name: "log",
		async sendBounce(input) {
			// Do not log the original message, sender, recipient, or receiver ID.
			logger.info(
				"Delivery status notification simulated (EMAIL_PROVIDER=log)",
				{
					reason: input.reason,
				},
			);
			return { messageId: logged().messageId };
		},
		...unverifiedDomains(),
		...noSuppressionList,
		async send(email: OutgoingEmail) {
			logger.info("Email not sent (EMAIL_PROVIDER=log)", {
				from: email.from,
				to: email.to,
				cc: email.cc,
				bcc: email.bcc,
				subject: email.subject,
				text: email.text,
			});
			return logged();
		},
		async sendRaw(email: OutgoingRawEmail) {
			logger.info("Raw email not sent (EMAIL_PROVIDER=log)", {
				from: email.from,
				to: email.to,
				size: email.raw.byteLength,
			});
			return logged();
		},
	};
}

/** Plain SMTP for self-hosted installations, configured with SMTP_*. */
export function createSmtpProvider(): EmailProvider {
	const port = Number(process.env.SMTP_PORT ?? "587");
	const transport = nodemailer.createTransport({
		host: process.env.SMTP_HOST,
		port,
		secure: port === 465,
		auth: process.env.SMTP_USER
			? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
			: undefined,
	});

	return {
		name: "smtp",
		// No native DSN support: never fabricate an ordinary SMTP auto-reply.
		...unverifiedDomains(),
		...noSuppressionList,
		async send(email: OutgoingEmail) {
			const info = await transport.sendMail({
				from: email.from,
				to: email.to,
				cc: email.cc,
				bcc: email.bcc,
				replyTo: email.replyTo,
				subject: email.subject,
				html: email.html || undefined,
				text: email.text || undefined,
				headers: email.headers,
			});
			return smtpSent(info);
		},
		async sendRaw(email: OutgoingRawEmail) {
			const info = await transport.sendMail({
				envelope: { from: email.from, to: email.to },
				raw: Buffer.from(email.raw),
			});
			return smtpSent(info);
		},
	};
}
